using System.Net;
using System.Net.Http.Json;
using Cicek.Application.Ordering;
using Cicek.Application.Shops;
using Cicek.Domain.Ordering;
using static Cicek.Api.Tests.Marketplace.MarketplaceDriver;

namespace Cicek.Api.Tests.Marketplace;

/// <summary>
/// Customer delivery details (name, phone, address, gift message) are disclosed to a shop's members only while the shop may
/// fulfil orders. The rule is applied by the API response itself, to owners and staff alike; the stored data is untouched.
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class ShopOrderPrivacyTests(ApiTestHost host)
{
    // Distinctive ASCII fragments of the delivery fixture (MarketplaceDriver.Delivery): they must not appear anywhere in a withheld response.
    private static readonly string[] Fragments = ["Moda Cad. 5", "555 000 00 00", "Ayşe", "Yılmaz", "doğdun", "34710", "999 88 77"];

    private readonly MarketplaceDriver _driver = new(host);

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static string Unique(string prefix) => $"{prefix} {Guid.NewGuid():N}";

    private async Task<string> PaidOrderAsync(HttpClient customer, Guid productId)
    {
        await SetCartItemAsync(customer, productId, 1);
        var number = (await CheckoutOkAsync(customer)).Orders[0].OrderNumber;
        await _driver.RecordPaymentAsync(number);
        return number;
    }

    private static async Task<(OrderDetailDto Order, string Raw, HttpResponseMessage Response)> DetailAsync(HttpClient client, string url)
    {
        var response = await client.GetAsync(url, Ct);
        var raw = await response.Content.ReadAsStringAsync(Ct);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return (System.Text.Json.JsonSerializer.Deserialize<OrderDetailDto>(raw, Json)!, raw, response);
    }

    private static void AssertWithheld(OrderDetailDto order, string raw)
    {
        Assert.Null(order.Delivery);
        Assert.Empty(order.AvailableActions);
        Assert.DoesNotContain("deliveryDate", raw, StringComparison.OrdinalIgnoreCase);
        foreach (var fragment in Fragments)
        {
            Assert.DoesNotContain(fragment, raw, StringComparison.OrdinalIgnoreCase);
        }

        // The historical and financial record stays.
        Assert.NotNull(order.Financials);
        Assert.True(order.Financials.Commission > 0);
        Assert.True(order.Financials.ShopEarnings > 0);
        Assert.True(order.Total > 0);
        Assert.NotEmpty(order.Items);
        Assert.NotEmpty(order.History);
    }

    [Fact]
    public async Task A_suspended_shops_owner_and_staff_get_no_delivery_details_for_open_or_finished_orders()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var customer = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Private"));
        using var staff = await _driver.StaffAsync(shop.Id);
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 10);
        var open = await PaidOrderAsync(customer, product.Id);
        var finished = await PaidOrderAsync(customer, product.Id);
        await ReadAsync<OrderDetailDto>(await customer.PostAsJsonAsync($"/api/v1/me/orders/{finished}/cancel", new ReasonRequest("Changed my mind, call me on +994 50 999 88 77"), Json, Ct)); // customer-typed free text can hold personal data
        string Url(string order) => $"/api/v1/my/shops/{shop.Id}/orders/{order}";

        // Active: owner and staff see the delivery details and the actions they may take.
        foreach (var member in new[] { owner, staff })
        {
            var (order, _, _) = await DetailAsync(member, Url(open));
            Assert.Equal("Moda Cad. 5", order.Delivery?.AddressLine);
            Assert.Contains("accept", order.AvailableActions);
        }

        await ReadAsync<ShopManagementDto>(await admin.PostAsJsonAsync($"/api/v1/admin/shops/{shop.Id}/suspend", new SuspendShopRequest("Policy review"), Json, Ct));

        foreach (var member in new[] { owner, staff })
        {
            foreach (var number in new[] { open, finished })
            {
                var (order, raw, response) = await DetailAsync(member, Url(number));
                AssertWithheld(order, raw);
                Assert.Null(order.CancellationReason);
                Assert.All(order.History.Where(h => h.Actor == OrderActor.Customer), h => Assert.Null(h.Reason));
                Assert.Contains("no-store", response.Headers.CacheControl?.ToString());
            }

            var list = await member.GetAsync($"/api/v1/my/shops/{shop.Id}/orders", Ct);
            var listBody = await list.Content.ReadAsStringAsync(Ct);
            Assert.Equal(HttpStatusCode.OK, list.StatusCode);
            Assert.All(Fragments, f => Assert.DoesNotContain(f, listBody, StringComparison.OrdinalIgnoreCase));
        }

        // The customer keeps their own delivery details; the administrator keeps the existing permission-based access.
        var own = (await DetailAsync(customer, $"/api/v1/me/orders/{open}")).Order;
        Assert.Equal("Moda Cad. 5", own.Delivery?.AddressLine);
        var asAdmin = (await DetailAsync(admin, $"/api/v1/admin/orders/{open}")).Order;
        Assert.Equal("Moda Cad. 5", asAdmin.Delivery?.AddressLine);
        Assert.Contains("cancel", asAdmin.AvailableActions);

        // Reinstated: everything is back for the shop.
        await ReadAsync<ShopManagementDto>(await admin.PostAsync($"/api/v1/admin/shops/{shop.Id}/reinstate", null, Ct));
        foreach (var member in new[] { owner, staff })
        {
            var (order, _, _) = await DetailAsync(member, Url(open));
            Assert.Equal("Moda Cad. 5", order.Delivery?.AddressLine);
            Assert.Contains("accept", order.AvailableActions);
        }
    }

    [Fact]
    public async Task An_inactive_shop_still_sees_delivery_details_and_its_actions()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var customer = await _driver.CustomerAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Closed"));
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 10);
        var number = await PaidOrderAsync(customer, product.Id);
        await ReadAsync<ShopManagementDto>(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/close", null, Ct));

        var (order, _, _) = await DetailAsync(owner, $"/api/v1/my/shops/{shop.Id}/orders/{number}");

        Assert.Equal("Moda Cad. 5", order.Delivery?.AddressLine);
        Assert.Contains("accept", order.AvailableActions);
    }

    [Fact]
    public async Task Another_shops_members_cannot_read_the_order_whatever_the_status()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var other = await _driver.CustomerAsync();
        using var customer = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Mine"));
        var otherShop = await _driver.ActiveShopAsync(other, Unique("Theirs"));
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 10);
        var number = await PaidOrderAsync(customer, product.Id);
        await admin.PostAsJsonAsync($"/api/v1/admin/shops/{shop.Id}/suspend", new SuspendShopRequest("Policy review"), Json, Ct);

        var viaOwnShop = await other.GetAsync($"/api/v1/my/shops/{otherShop.Id}/orders/{number}", Ct);
        var viaTheirShop = await other.GetAsync($"/api/v1/my/shops/{shop.Id}/orders/{number}", Ct);

        Assert.Equal(HttpStatusCode.NotFound, viaOwnShop.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, viaTheirShop.StatusCode);
        Assert.Equal("shop.forbidden", await ProblemCodeAsync(viaTheirShop));
    }

    [Fact]
    public async Task Staff_work_within_their_permissions_and_are_bound_by_the_shop_status()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var customer = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Crew"));
        using var staff = await _driver.StaffAsync(shop.Id);
        var product = await CreateProductAsync(owner, shop.Id, "Gül", 100m, 10);
        var number = await PaidOrderAsync(customer, product.Id);

        // Staff may run orders and the catalogue, but may not edit the shop profile.
        Assert.Equal(HttpStatusCode.OK, (await staff.PostAsync($"/api/v1/my/shops/{shop.Id}/orders/{number}/accept", null, Ct)).StatusCode);
        await CreateProductAsync(staff, shop.Id, "Lale", 50m, 3);
        var current = await ReadAsync<ShopManagementDto>(await staff.GetAsync($"/api/v1/my/shops/{shop.Id}", Ct));
        var profile = await staff.PutAsJsonAsync($"/api/v1/my/shops/{shop.Id}", new UpdateShopProfileRequest(Profile("Staff edit"), current.Version), Json, Ct);
        Assert.Equal(HttpStatusCode.Forbidden, profile.StatusCode);
        Assert.Equal("shop.forbidden", await ProblemCodeAsync(profile));

        // After a suspension the same staff member is refused (status is checked after permission, for every role).
        await admin.PostAsJsonAsync($"/api/v1/admin/shops/{shop.Id}/suspend", new SuspendShopRequest("Policy review"), Json, Ct);
        var order = await staff.PostAsync($"/api/v1/my/shops/{shop.Id}/orders/{number}/start-preparation", null, Ct);
        var catalogue = await staff.PostAsJsonAsync($"/api/v1/my/shops/{shop.Id}/products", Product("Late", 10m, 1), Json, Ct);
        Assert.Equal(HttpStatusCode.Conflict, order.StatusCode);
        Assert.Equal("shop.operation_not_allowed", await ProblemCodeAsync(order));
        Assert.Equal(HttpStatusCode.Conflict, catalogue.StatusCode);
        Assert.Equal(OrderStatus.Accepted, (await ReadAsync<OrderDetailDto>(await customer.GetAsync($"/api/v1/me/orders/{number}", Ct))).Status);
    }
}
