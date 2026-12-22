using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Cicek.Application.Catalog;
using Cicek.Application.Common;
using Cicek.Application.Ordering;
using Cicek.Application.Shops;
using Cicek.Domain.Catalog;
using Cicek.Domain.Ordering;
using Cicek.Domain.Shops;
using static Cicek.Api.Tests.Marketplace.MarketplaceDriver;

namespace Cicek.Api.Tests.Marketplace;

/// <summary>
/// Shop status is part of seller authorization, enforced by the API itself (not by the UI or the BFF): membership says who
/// may act, the shop's status says whether that kind of work is allowed right now (ShopOperationPolicy).
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class ShopStatusAuthorizationTests(ApiTestHost host)
{
    private const string Denied = "shop.operation_not_allowed";

    private static readonly byte[] PngBytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0x0D, 0x49, 0x48, 0x44, 0x52];

    private readonly MarketplaceDriver _driver = new(host);

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static string Unique(string prefix) => $"{prefix} {Guid.NewGuid():N}";

    private static MultipartFormDataContent Png()
    {
        var part = new ByteArrayContent(PngBytes);
        part.Headers.ContentType = new MediaTypeHeaderValue("image/png");
        return new MultipartFormDataContent { { part, "file", "logo.png" } };
    }

    private static async Task<ShopManagementDto> ApplyAsync(HttpClient owner) =>
        await ReadAsync<ShopManagementDto>(await owner.PostAsJsonAsync("/api/v1/shops", Profile(Unique("Status")), Json, Ct), HttpStatusCode.Created);

    private static async Task<ShopManagementDto> AdminActionAsync(HttpClient admin, Guid shopId, string action, string? reason = null) =>
        await ReadAsync<ShopManagementDto>(reason is null
            ? await admin.PostAsync($"/api/v1/admin/shops/{shopId}/{action}", null, Ct)
            : await admin.PostAsJsonAsync($"/api/v1/admin/shops/{shopId}/{action}", new SuspendShopRequest(reason), Json, Ct));

    private static async Task AssertDeniedAsync(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal(Denied, await ProblemCodeAsync(response));
    }

    private static async Task AssertSellingDeniedAsync(HttpClient owner, Guid shopId, Guid productId, long version)
    {
        await AssertDeniedAsync(await owner.PostAsJsonAsync($"/api/v1/my/shops/{shopId}/products", Product("Injected", 10m, 3), Json, Ct));
        await AssertDeniedAsync(await owner.PutAsJsonAsync($"/api/v1/my/shops/{shopId}/products/{productId}", Product("Changed", 1m, 99, version), Json, Ct));
        await AssertDeniedAsync(await owner.PostAsync($"/api/v1/my/shops/{shopId}/products/{productId}/activate", null, Ct));
        await AssertDeniedAsync(await owner.PostAsync($"/api/v1/my/shops/{shopId}/products/{productId}/deactivate", null, Ct));
    }

    [Fact]
    public async Task Pending_and_rejected_shops_can_manage_their_application_but_cannot_sell()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await ApplyAsync(owner);

        foreach (var stage in new[] { "pending", "rejected" })
        {
            if (stage == "rejected")
            {
                await AdminActionAsync(admin, shop.Id, "reject", "Business license missing");
            }

            // Not allowed: any catalogue or stock work, and any order fulfilment (there are no orders, but the route must still refuse).
            await AssertSellingDeniedAsync(owner, shop.Id, Guid.NewGuid(), 1);
            await AssertDeniedAsync(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/orders/CK-NOPE/accept", null, Ct));

            // Allowed: seeing the own application and status, editing the profile, uploading profile images.
            var current = await ReadAsync<ShopManagementDto>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}", Ct));
            Assert.Equal(stage == "pending" ? ShopStatus.PendingApproval : ShopStatus.Rejected, current.Status);
            if (stage == "rejected")
            {
                Assert.Equal("Business license missing", current.StatusReason);
            }

            await ReadAsync<ShopManagementDto>(await owner.PutAsJsonAsync($"/api/v1/my/shops/{shop.Id}",
                new UpdateShopProfileRequest(Profile(Unique("Edited")), current.Version), Json, Ct));
            Assert.Equal(HttpStatusCode.Created, (await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/images", Png(), Ct)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/products", Ct)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/orders", Ct)).StatusCode);
        }

        // Reapplication: resubmission and approval restore normal operation.
        await ReadAsync<ShopManagementDto>(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/resubmit", null, Ct));
        await AdminActionAsync(admin, shop.Id, "approve");
        await CreateProductAsync(owner, shop.Id, "Gül", 100m, 5);
    }

    [Fact]
    public async Task A_suspended_shop_cannot_sell_edit_or_upload_but_can_read_its_status_and_orders()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var customer = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Suspended"));
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 5);
        await SetCartItemAsync(customer, product.Id, 1);
        var orderNumber = (await CheckoutOkAsync(customer)).Orders[0].OrderNumber;
        await _driver.RecordPaymentAsync(orderNumber);

        var before = await ReadAsync<ShopProductDto>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/products/{product.Id}", Ct));
        var suspended = await AdminActionAsync(admin, shop.Id, "suspend", "Policy review");
        Assert.Equal(ShopStatus.Suspended, suspended.Status);

        await AssertSellingDeniedAsync(owner, shop.Id, product.Id, before.Version);
        await AssertDeniedAsync(await owner.PutAsJsonAsync($"/api/v1/my/shops/{shop.Id}",
            new UpdateShopProfileRequest(Profile("Edited while suspended"), suspended.Version), Json, Ct));
        await AssertDeniedAsync(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/images", Png(), Ct));

        // Nothing changed.
        var unchanged = await ReadAsync<ShopProductDto>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/products/{product.Id}", Ct));
        Assert.Equal(before.Name, unchanged.Name);
        Assert.Equal(before.Version, unchanged.Version);
        Assert.Equal(before.StockQuantity, unchanged.StockQuantity);
        Assert.Equal(ProductStatus.Active, unchanged.Status);

        // Status information and history stay readable.
        var view = await ReadAsync<ShopManagementDto>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}", Ct));
        Assert.Equal(ShopStatus.Suspended, view.Status);
        Assert.Equal("Policy review", view.StatusReason);
        Assert.Equal(HttpStatusCode.OK, (await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/products", Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/orders/{orderNumber}", Ct)).StatusCode);

        // Seller-side order transitions are refused too (see the dedicated test); the administrator can still resolve the order.
        await AssertDeniedAsync(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/orders/{orderNumber}/accept", null, Ct));
        var cancelled = await ReadAsync<OrderDetailDto>(await admin.PostAsJsonAsync($"/api/v1/admin/orders/{orderNumber}/cancel", new ReasonRequest("Shop suspended"), Json, Ct));
        Assert.Equal(OrderStatus.Cancelled, cancelled.Status);
    }

    private async Task<string> PaidOrderAsync(HttpClient customer, Guid productId)
    {
        await SetCartItemAsync(customer, productId, 1);
        var number = (await CheckoutOkAsync(customer)).Orders[0].OrderNumber;
        await _driver.RecordPaymentAsync(number);
        return number;
    }

    private static async Task<OrderStatus> CustomerViewAsync(HttpClient customer, string orderNumber) =>
        (await ReadAsync<OrderDetailDto>(await customer.GetAsync($"/api/v1/me/orders/{orderNumber}", Ct))).Status;

    [Fact]
    public async Task A_suspended_shop_performs_no_seller_order_transition_while_customers_and_administrators_keep_their_access()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var customer = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Frozen"));
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 10);
        string Route(string order, string action) => $"/api/v1/my/shops/{shop.Id}/orders/{order}/{action}";

        // One order per workflow stage, so each seller action is refused because of the status and not because of the order state.
        var paid = await PaidOrderAsync(customer, product.Id);
        var accepted = await PaidOrderAsync(customer, product.Id);
        var preparing = await PaidOrderAsync(customer, product.Id);
        var ready = await PaidOrderAsync(customer, product.Id);
        var cancellable = await PaidOrderAsync(customer, product.Id);
        foreach (var number in new[] { accepted, preparing, ready })
        {
            await ReadAsync<OrderDetailDto>(await owner.PostAsync(Route(number, "accept"), null, Ct));
        }

        foreach (var number in new[] { preparing, ready })
        {
            await ReadAsync<OrderDetailDto>(await owner.PostAsync(Route(number, "start-preparation"), null, Ct));
        }

        await ReadAsync<OrderDetailDto>(await owner.PostAsync(Route(ready, "mark-ready"), null, Ct));
        var stockBefore = (await ReadAsync<ShopProductDto>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/products/{product.Id}", Ct))).StockQuantity;

        await AdminActionAsync(admin, shop.Id, "suspend", "Policy review");

        await AssertDeniedAsync(await owner.PostAsync(Route(paid, "accept"), null, Ct));
        await AssertDeniedAsync(await owner.PostAsJsonAsync(Route(paid, "reject"), new ReasonRequest("Out of flowers"), Json, Ct));
        await AssertDeniedAsync(await owner.PostAsync(Route(accepted, "start-preparation"), null, Ct));
        await AssertDeniedAsync(await owner.PostAsync(Route(preparing, "mark-ready"), null, Ct));
        await AssertDeniedAsync(await owner.PostAsync(Route(ready, "mark-delivered"), null, Ct));

        // Nothing moved, no stock was released, and the customer still sees every order exactly as before.
        Assert.Equal(OrderStatus.Paid, await CustomerViewAsync(customer, paid));
        Assert.Equal(OrderStatus.Accepted, await CustomerViewAsync(customer, accepted));
        Assert.Equal(OrderStatus.Preparing, await CustomerViewAsync(customer, preparing));
        Assert.Equal(OrderStatus.ReadyForDelivery, await CustomerViewAsync(customer, ready));
        Assert.Equal(stockBefore, (await ReadAsync<ShopProductDto>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/products/{product.Id}", Ct))).StockQuantity);
        var listed = await ReadAsync<PagedResult<OrderSummaryDto>>(await customer.GetAsync("/api/v1/me/orders", Ct));
        Assert.Equal(5, listed.Items.Count(o => o.ShopId == shop.Id));

        // The shop still reads its own orders (history and financial records are kept).
        Assert.Equal(HttpStatusCode.OK, (await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/orders", Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/orders/{paid}", Ct)).StatusCode);

        // Administrator intervention is unchanged: an order is cancelled, its stock is released, nothing else is touched.
        var cancelled = await ReadAsync<OrderDetailDto>(await admin.PostAsJsonAsync($"/api/v1/admin/orders/{paid}/cancel", new ReasonRequest("Shop suspended"), Json, Ct));
        Assert.Equal(OrderStatus.Cancelled, cancelled.Status);
        Assert.Equal(stockBefore + 1, (await ReadAsync<ShopProductDto>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/products/{product.Id}", Ct))).StockQuantity);
        Assert.Equal(OrderStatus.Cancelled, await CustomerViewAsync(customer, paid));
        Assert.Equal(OrderStatus.Accepted, await CustomerViewAsync(customer, accepted));

        // The customer can still cancel their own Paid order of the suspended shop (their right does not depend on the shop).
        var customerCancelled = await ReadAsync<OrderDetailDto>(await customer.PostAsJsonAsync($"/api/v1/me/orders/{cancellable}/cancel", new ReasonRequest("Changed my mind"), Json, Ct));
        Assert.Equal(OrderStatus.Cancelled, customerCancelled.Status);
    }

    [Fact]
    public async Task Non_members_never_learn_the_shop_status()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var stranger = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Hidden"));
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 5);
        await AdminActionAsync(admin, shop.Id, "suspend", "Policy review");

        var attempts = new[]
        {
            await stranger.PostAsJsonAsync($"/api/v1/my/shops/{shop.Id}/products", Product("Injected", 10m, 3), Json, Ct),
            await stranger.PutAsJsonAsync($"/api/v1/my/shops/{shop.Id}/products/{product.Id}", Product("Changed", 1m, 9, product.Version), Json, Ct),
            await stranger.PostAsync($"/api/v1/my/shops/{shop.Id}/products/{product.Id}/deactivate", null, Ct),
            await stranger.PostAsync($"/api/v1/my/shops/{shop.Id}/images", Png(), Ct),
            await stranger.PostAsync($"/api/v1/my/shops/{shop.Id}/orders/CK-NOPE/accept", null, Ct),
            await stranger.PutAsJsonAsync($"/api/v1/my/shops/{shop.Id}", new UpdateShopProfileRequest(Profile("Hijacked"), shop.Version), Json, Ct),
        };

        Assert.All(attempts, r => Assert.Equal(HttpStatusCode.Forbidden, r.StatusCode));
        foreach (var attempt in attempts)
        {
            Assert.Equal("shop.forbidden", await ProblemCodeAsync(attempt)); // the same answer whatever the status
        }
    }

    [Fact]
    public async Task Open_close_and_resubmit_stay_refused_on_a_suspended_shop()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Guarded"));
        await AdminActionAsync(admin, shop.Id, "suspend", "Policy review");

        // Guarded by the shop's own lifecycle rules (422), not by the operation policy; pinned so it cannot regress.
        foreach (var route in new[] { "open", "close", "resubmit" })
        {
            Assert.Equal(HttpStatusCode.UnprocessableEntity, (await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/{route}", null, Ct)).StatusCode);
        }

        var view = await ReadAsync<ShopManagementDto>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}", Ct));
        Assert.Equal(ShopStatus.Suspended, view.Status);
    }

    [Fact]
    public async Task An_inactive_shop_keeps_catalogue_upkeep_and_a_reinstated_shop_sells_again()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Closed"));
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 5);

        await ReadAsync<ShopManagementDto>(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/close", null, Ct));
        var updated = await ReadAsync<ShopProductDto>(await owner.PutAsJsonAsync(
            $"/api/v1/my/shops/{shop.Id}/products/{product.Id}", Product("Gül 2", 120m, 8, product.Version), Json, Ct));
        Assert.Equal(8, updated.StockQuantity);
        Assert.Equal(HttpStatusCode.Created, (await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/images", Png(), Ct)).StatusCode);

        await ReadAsync<ShopManagementDto>(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/open", null, Ct));
        await AdminActionAsync(admin, shop.Id, "suspend", "Policy review");
        await AssertSellingDeniedAsync(owner, shop.Id, product.Id, updated.Version);

        await AdminActionAsync(admin, shop.Id, "reinstate");
        await CreateProductAsync(owner, shop.Id, "Lale", 50m, 2);
    }

    [Fact]
    public async Task Status_is_checked_per_shop_for_an_account_with_several_shops()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var healthy = await _driver.ActiveShopAsync(owner, Unique("Healthy"));
        var blocked = await _driver.ActiveShopAsync(owner, Unique("Blocked"));
        await AdminActionAsync(admin, blocked.Id, "suspend", "Policy review");

        await CreateProductAsync(owner, healthy.Id, "Gül", 100m, 5);
        await AssertDeniedAsync(await owner.PostAsJsonAsync($"/api/v1/my/shops/{blocked.Id}/products", Product("Injected", 10m, 3), Json, Ct));

        var mine = await ReadAsync<IReadOnlyList<ShopManagementDto>>(await owner.GetAsync("/api/v1/my/shops", Ct));
        Assert.Contains(mine, s => s.Id == blocked.Id && s.Status == ShopStatus.Suspended);
        Assert.Contains(mine, s => s.Id == healthy.Id && s.Status == ShopStatus.Active);
    }

    [Fact]
    public async Task A_suspension_is_enforced_on_the_very_next_seller_write()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Next"));
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 5);

        await AdminActionAsync(admin, shop.Id, "suspend", "Policy review");
        await AssertDeniedAsync(await owner.PutAsJsonAsync($"/api/v1/my/shops/{shop.Id}/products/{product.Id}", Product("Gül", 100m, 500, product.Version), Json, Ct));

        var page = await ReadAsync<PagedResult<ShopProductDto>>(await owner.GetAsync($"/api/v1/my/shops/{shop.Id}/products", Ct));
        Assert.Equal(5, Assert.Single(page.Items).StockQuantity);
    }
}
