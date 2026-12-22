using System.Net;
using System.Net.Http.Json;
using Cicek.Application.Carts;
using Cicek.Application.Catalog;
using Cicek.Application.Common;
using Cicek.Application.Ordering;
using Cicek.Application.Shops;
using Cicek.Domain.Ordering;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using static Cicek.Api.Tests.Marketplace.MarketplaceDriver;

namespace Cicek.Api.Tests.Marketplace;

/// <summary>
/// What customers and the public can reach for a shop in each actual lifecycle status. Only an Active shop is visible and
/// purchasable; a customer's existing cart lines and orders are never deleted or hidden when the status changes.
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class ShopStatusExposureTests(ApiTestHost host)
{
    private readonly MarketplaceDriver _driver = new(host);

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    public static TheoryData<ShopStatus> AllStatuses =>
    [
        ShopStatus.PendingApproval,
        ShopStatus.Rejected,
        ShopStatus.Active,
        ShopStatus.Inactive,
        ShopStatus.Suspended,
    ];

    /// <summary>
    /// Pending and Rejected shops that own products can only exist as data created before the status policy (a shop can no
    /// longer prepare a catalogue), so the fixture writes the status directly; production code gets no bypass.
    /// </summary>
    private async Task MoveShopToAsync(HttpClient owner, Guid shopId, ShopStatus status)
    {
        using var admin = await _driver.AdminAsync();
        switch (status)
        {
            case ShopStatus.Active:
                break;
            case ShopStatus.Inactive:
                await ReadAsync<ShopManagementDto>(await owner.PostAsync($"/api/v1/my/shops/{shopId}/close", null, Ct));
                break;
            case ShopStatus.Suspended:
                await ReadAsync<ShopManagementDto>(await admin.PostAsJsonAsync($"/api/v1/admin/shops/{shopId}/suspend", new SuspendShopRequest("Policy review"), Json, Ct));
                break;
            default:
                await using (var scope = host.Factory!.Services.CreateAsyncScope())
                {
                    var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
                    var shop = await db.Shops.SingleAsync(s => s.Id == shopId, Ct);
                    db.Entry(shop).Property(nameof(Shop.Status)).CurrentValue = status;
                    await db.SaveChangesAsync(Ct);
                }

                break;
        }
    }

    [Theory]
    [MemberData(nameof(AllStatuses))]
    public async Task Only_an_active_shop_is_public_and_purchasable_and_nothing_existing_is_lost(ShopStatus status)
    {
        host.SkipIfUnavailable();
        var visible = status == ShopStatus.Active;
        using var owner = await _driver.CustomerAsync();
        using var holder = await _driver.CustomerAsync();   // has the product in the cart before the status changes
        using var buyer = await _driver.CustomerAsync();    // has a paid order before the status changes
        using var newcomer = await _driver.CustomerAsync(); // tries to add the product afterwards
        using var anonymous = host.CreateClient();
        var name = $"Exposure {Guid.NewGuid():N}";
        var shop = await _driver.ActiveShopAsync(owner, name);
        var product = await CreateProductAsync(owner, shop.Id, name, 100m, 10);

        await SetCartItemAsync(holder, product.Id, 1);
        await SetCartItemAsync(buyer, product.Id, 1);
        var orderNumber = (await CheckoutOkAsync(buyer)).Orders[0].OrderNumber;
        await _driver.RecordPaymentAsync(orderNumber);

        await MoveShopToAsync(owner, shop.Id, status);

        // Public shop visibility and listing.
        Assert.Equal(visible ? HttpStatusCode.OK : HttpStatusCode.NotFound, (await anonymous.GetAsync($"/api/v1/shops/{shop.Slug}", Ct)).StatusCode);
        var shops = await ReadAsync<PagedResult<PublicShopDto>>(await anonymous.GetAsync($"/api/v1/shops?q={Uri.EscapeDataString(name)}", Ct));
        Assert.Equal(visible, shops.Items.Any(s => s.Id == shop.Id));

        // Public product visibility, search and direct access.
        Assert.Equal(visible ? HttpStatusCode.OK : HttpStatusCode.NotFound, (await anonymous.GetAsync($"/api/v1/products/{product.Id}", Ct)).StatusCode);
        var products = await ReadAsync<PagedResult<ProductCardDto>>(await anonymous.GetAsync($"/api/v1/products?shopId={shop.Id}", Ct));
        Assert.Equal(visible, products.Items.Any(p => p.Id == product.Id));

        // Cart eligibility: a new line is refused; the existing line stays in the cart but cannot be checked out.
        var added = await SetCartItemAsync(newcomer, product.Id, 1);
        Assert.Equal(visible, added.IsSuccessStatusCode);
        if (!visible)
        {
            Assert.Equal("cart.product_unavailable", await ProblemCodeAsync(added));
        }

        var cart = await ReadAsync<CartDto>(await holder.GetAsync("/api/v1/cart", Ct));
        var line = Assert.Single(Assert.Single(cart.Shops).Lines);
        Assert.Equal(product.Id, line.ProductId);
        Assert.Equal(visible ? CartLineIssue.None : CartLineIssue.ShopClosed, line.Issue);
        Assert.Equal(visible, cart.CanCheckout);

        // Checkout eligibility.
        var checkout = await CheckoutAsync(holder);
        if (visible)
        {
            Assert.Equal(HttpStatusCode.OK, checkout.StatusCode);
        }
        else
        {
            Assert.Equal(HttpStatusCode.Conflict, checkout.StatusCode);
            Assert.Equal("checkout.items_unavailable", await ProblemCodeAsync(checkout));
        }

        // Existing order visibility: the customer keeps their order whatever happened to the shop.
        var order = await ReadAsync<OrderDetailDto>(await buyer.GetAsync($"/api/v1/me/orders/{orderNumber}", Ct));
        Assert.Equal(OrderStatus.Paid, order.Status);

        // Seller operation eligibility follows the shop operation policy: reading stays possible, selling work does not.
        var mine = await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/orders/{orderNumber}", Ct);
        Assert.Equal(HttpStatusCode.OK, mine.StatusCode);
        var accept = await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/orders/{orderNumber}/accept", null, Ct);
        var mayFulfil = ShopOperationPolicy.Allows(status, ShopOperation.FulfilOrders);
        Assert.Equal(mayFulfil ? HttpStatusCode.OK : HttpStatusCode.Conflict, accept.StatusCode);
        if (!mayFulfil)
        {
            Assert.Equal("shop.operation_not_allowed", await ProblemCodeAsync(accept));
        }
    }
}
