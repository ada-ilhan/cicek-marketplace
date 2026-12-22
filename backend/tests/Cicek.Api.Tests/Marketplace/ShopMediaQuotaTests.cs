using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Cicek.Application.Shops;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using static Cicek.Api.Tests.Marketplace.MarketplaceDriver;

namespace Cicek.Api.Tests.Marketplace;

/// <summary>
/// Image allowance by shop status: onboarding shops (pending, rejected) 5, approved shops (active, inactive) the full limit,
/// suspended shops none. Existing images are never deleted; a shop above its allowance simply cannot add more.
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class ShopMediaQuotaTests(ApiTestHost host)
{
    private const int OnboardingLimit = 5;

    private static readonly byte[] PngBytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0x0D, 0x49, 0x48, 0x44, 0x52];

    private readonly MarketplaceDriver _driver = new(host);

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static string Unique(string prefix) => $"{prefix} {Guid.NewGuid():N}";

    private static async Task<HttpResponseMessage> UploadAsync(HttpClient client, Guid shopId)
    {
        var part = new ByteArrayContent(PngBytes);
        part.Headers.ContentType = new MediaTypeHeaderValue("image/png");
        using var form = new MultipartFormDataContent { { part, "file", "logo.png" } };
        return await client.PostAsync($"/api/v1/my/shops/{shopId}/images", form, Ct);
    }

    private static async Task UploadManyAsync(HttpClient client, Guid shopId, int count)
    {
        for (var i = 0; i < count; i++)
        {
            Assert.Equal(HttpStatusCode.Created, (await UploadAsync(client, shopId)).StatusCode);
        }
    }

    private static async Task AssertLimitReachedAsync(HttpClient client, Guid shopId)
    {
        var response = await UploadAsync(client, shopId);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal("media.limit_reached", await ProblemCodeAsync(response));
    }

    private int StoredObjects() => Directory.GetFiles(host.MediaDirectory, "*", SearchOption.AllDirectories).Length;

    private async Task<int> RowsAsync(Guid shopId)
    {
        await using var scope = host.Factory!.Services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().MediaImages.AsNoTracking().CountAsync(m => m.ShopId == shopId, Ct);
    }

    [Fact]
    public async Task Pending_and_rejected_shops_may_store_five_images_and_a_refused_upload_leaves_no_object()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await ReadAsync<ShopManagementDto>(await owner.PostAsJsonAsync("/api/v1/shops", Profile(Unique("Onboarding")), Json, Ct), HttpStatusCode.Created);

        await UploadManyAsync(owner, shop.Id, OnboardingLimit);
        var objects = StoredObjects();
        await AssertLimitReachedAsync(owner, shop.Id);
        Assert.Equal(objects, StoredObjects()); // the refused upload's bytes were removed again
        Assert.Equal(OnboardingLimit, await RowsAsync(shop.Id));

        // Rejected and reapplied shops are still in onboarding.
        await ReadAsync<ShopManagementDto>(await admin.PostAsJsonAsync($"/api/v1/admin/shops/{shop.Id}/reject", new SuspendShopRequest("Business license missing"), Json, Ct));
        await AssertLimitReachedAsync(owner, shop.Id);
        await ReadAsync<ShopManagementDto>(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/resubmit", null, Ct));
        await AssertLimitReachedAsync(owner, shop.Id);

        // Approval raises the allowance to the normal one.
        await ReadAsync<ShopManagementDto>(await admin.PostAsync($"/api/v1/admin/shops/{shop.Id}/approve", null, Ct));
        Assert.Equal(HttpStatusCode.Created, (await UploadAsync(owner, shop.Id)).StatusCode);
        Assert.Equal(OnboardingLimit + 1, await RowsAsync(shop.Id));
    }

    [Fact]
    public async Task Active_and_inactive_shops_keep_the_full_allowance_and_a_suspended_shop_has_none()
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Approved"));

        await UploadManyAsync(owner, shop.Id, OnboardingLimit + 2); // well above the onboarding allowance
        await ReadAsync<ShopManagementDto>(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/close", null, Ct));
        Assert.Equal(HttpStatusCode.Created, (await UploadAsync(owner, shop.Id)).StatusCode);
        await ReadAsync<ShopManagementDto>(await owner.PostAsync($"/api/v1/my/shops/{shop.Id}/open", null, Ct));

        await ReadAsync<ShopManagementDto>(await admin.PostAsJsonAsync($"/api/v1/admin/shops/{shop.Id}/suspend", new SuspendShopRequest("Policy review"), Json, Ct));
        var objects = StoredObjects();
        var denied = await UploadAsync(owner, shop.Id);
        Assert.Equal(HttpStatusCode.Conflict, denied.StatusCode);
        Assert.Equal("shop.operation_not_allowed", await ProblemCodeAsync(denied));
        Assert.Equal(OnboardingLimit + 3, await RowsAsync(shop.Id));
        Assert.Equal(objects, StoredObjects()); // nothing was stored for the refused upload
    }

    [Theory]
    [InlineData(ShopStatus.PendingApproval)]
    [InlineData(ShopStatus.Rejected)]
    public async Task A_shop_above_its_onboarding_allowance_keeps_every_image_and_cannot_add_more_until_approved_again(ShopStatus onboarding)
    {
        host.SkipIfUnavailable();
        using var owner = await _driver.CustomerAsync();
        var shop = await _driver.ActiveShopAsync(owner, Unique("Legacy"));
        await UploadManyAsync(owner, shop.Id, OnboardingLimit + 3);

        // Data from before the allowance existed: a shop back in onboarding with more images than the allowance.
        await _driver.ForceStatusAsync(shop.Id, onboarding);
        await AssertLimitReachedAsync(owner, shop.Id);
        Assert.Equal(OnboardingLimit + 3, await RowsAsync(shop.Id)); // nothing deleted

        await _driver.ForceStatusAsync(shop.Id, ShopStatus.Active);
        Assert.Equal(HttpStatusCode.Created, (await UploadAsync(owner, shop.Id)).StatusCode);
    }
}
