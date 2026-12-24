using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization;
using Cicek.Application.Authorization;
using Cicek.Application.Carts;
using Cicek.Application.Catalog;
using Cicek.Application.Ordering;
using Cicek.Application.Shops;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Cicek.Api.Tests.Marketplace;

/// <summary>Drives the real HTTP API as different actors (customer, shop owner, administrator).</summary>
internal sealed class MarketplaceDriver(ApiTestHost host)
{
    public static readonly Guid RosesCategory = new("0199d6a0-0000-7000-8000-000000000011");
    public static readonly Guid FlowersCategory = new("0199d6a0-0000-7000-8000-000000000001");
    public static readonly JsonSerializerOptions Json = new(JsonSerializerOptions.Web) { Converters = { new JsonStringEnumConverter() } };

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    public async Task<HttpClient> ClientAsync(params string[] roles)
    {
        var (client, _) = await host.CreatePortalClientAsync(roles);
        return client;
    }

    /// <summary>A client that presents ONE portal's credential on every request (for deliberate cross-portal negative tests).</summary>
    public Task<HttpClient> ClientWithCredentialOfAsync(Cicek.Domain.Identity.Portal credentialPortal, params string[] roles) =>
        host.CreateClientWithCredentialOfAsync(credentialPortal, roles);

    public Task<HttpClient> CustomerAsync() => ClientAsync(Roles.Customer);

    public Task<HttpClient> AdminAsync() => ClientAsync(Roles.Administrator);

    /// <summary>
    /// A customer account that is a Staff member of the shop. The product has no staff-management API yet, so the membership row
    /// is created directly through the domain type's own (internal) constructor: test data only, no production bypass.
    /// </summary>
    public async Task<HttpClient> StaffAsync(Guid shopId)
    {
        var (client, session) = await host.CreatePortalClientAsync(Roles.Customer);
        await using (var scope = host.Factory!.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var member = (ShopMember)Activator.CreateInstance(
                typeof(ShopMember), BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic, null,
                [shopId, session!.User.Id, ShopMemberRole.Staff, DateTimeOffset.UtcNow], null)!;
            db.ShopMembers.Add(member);
            await db.SaveChangesAsync(Ct);
        }

        return client;
    }

    /// <summary>
    /// Test fixture: writes a shop status that the API itself can no longer produce (a pending or rejected shop that already has
    /// products or images, i.e. data from before the status policy). Production code has no such path.
    /// </summary>
    public async Task ForceStatusAsync(Guid shopId, ShopStatus status)
    {
        await using var scope = host.Factory!.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var shop = await db.Shops.SingleAsync(s => s.Id == shopId, Ct);
        db.Entry(shop).Property(nameof(Shop.Status)).CurrentValue = status;
        await db.SaveChangesAsync(Ct);
    }

    public static DateOnly Tomorrow()
    {
        var zone = TimeZoneInfo.FindSystemTimeZoneById("Asia/Baku");
        return DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, zone).DateTime).AddDays(1);
    }

    public static ShopProfileRequest Profile(string name) =>
        new(name, "Taze çiçekler", "shop@example.com", "+90 555 111 22 33", "Bağdat Cad. 1", "Kadıköy", "İstanbul", "34710");

    public static CheckoutRequest Delivery() =>
        new("Ayşe Yılmaz", "+90 555 000 00 00", "Moda Cad. 5", "Kadıköy", "İstanbul", "34710", Tomorrow(), "İyi ki doğdun!");

    public static ProductUpsertRequest Product(string name, decimal price, int stock, long? version = null) =>
        new(RosesCategory, name, "Taze", price, stock, [new ProductImageInput("https://cdn.example.com/roses.jpg", "Güller")], version);

    /// <summary>Owner applies; an administrator approves. Returns the active shop.</summary>
    public async Task<ShopManagementDto> ActiveShopAsync(HttpClient owner, string name)
    {
        var shop = await ReadAsync<ShopManagementDto>(await owner.PostAsJsonAsync("/api/v1/shops", Profile(name), Json, Ct), HttpStatusCode.Created);
        using var admin = await AdminAsync();
        return await ReadAsync<ShopManagementDto>(await admin.PostAsync($"/api/v1/admin/shops/{shop.Id}/approve", null, Ct));
    }

    public static async Task<ShopProductDto> CreateProductAsync(HttpClient owner, Guid shopId, string name, decimal price, int stock) =>
        await ReadAsync<ShopProductDto>(
            await owner.PostAsJsonAsync($"/api/v1/my/shops/{shopId}/products", Product(name, price, stock), Json, Ct), HttpStatusCode.Created);

    public static Task<HttpResponseMessage> SetCartItemAsync(HttpClient customer, Guid productId, int quantity) =>
        customer.PutAsJsonAsync($"/api/v1/cart/items/{productId}", new SetCartItemRequest(quantity), Json, Ct);

    public static Task<HttpResponseMessage> CheckoutAsync(HttpClient customer, string? idempotencyKey = null)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/v1/checkout") { Content = JsonContent.Create(Delivery(), options: Json) };
        request.Headers.Add("Idempotency-Key", idempotencyKey ?? Guid.NewGuid().ToString());
        return customer.SendAsync(request, Ct);
    }

    public static async Task<CheckoutResultDto> CheckoutOkAsync(HttpClient customer, string? key = null) =>
        await ReadAsync<CheckoutResultDto>(await CheckoutAsync(customer, key));

    public async Task<OrderDetailDto> RecordPaymentAsync(string orderNumber)
    {
        using var admin = await AdminAsync();
        return await ReadAsync<OrderDetailDto>(
            await admin.PostAsJsonAsync($"/api/v1/admin/orders/{orderNumber}/record-payment", new RecordPaymentRequest("BANK-REF-1"), Json, Ct));
    }

    public static async Task<T> ReadAsync<T>(HttpResponseMessage response, HttpStatusCode expected = HttpStatusCode.OK)
    {
        var body = await response.Content.ReadAsStringAsync(Ct);
        Assert.True(response.StatusCode == expected, $"Expected {expected} but got {(int)response.StatusCode}: {body}");
        return JsonSerializer.Deserialize<T>(body, Json)!;
    }

    public static async Task<string?> ProblemCodeAsync(HttpResponseMessage response)
    {
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(Ct));
        return doc.RootElement.TryGetProperty("code", out var code) ? code.GetString() : null;
    }
}
