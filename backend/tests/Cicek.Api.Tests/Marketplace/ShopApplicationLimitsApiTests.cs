using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Cicek.Application.Authorization;
using Cicek.Application.Shops;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Persistence;
using Cicek.SharedKernel.Results;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using static Cicek.Api.Tests.Marketplace.MarketplaceDriver;

namespace Cicek.Api.Tests.Marketplace;

/// <summary>
/// The shop application policy as seen over HTTP: one pending application per applicant, three successful submissions
/// per rolling 24 hours, a structured 429 with Retry-After, and an administrator Reinstate that respects the pending rule.
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class ShopApplicationLimitsApiTests(ApiTestHost host)
{
    private readonly MarketplaceDriver _driver = new(host);

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static string Unique(string prefix) => $"{prefix} {Guid.NewGuid():N}";

    private static Task<HttpResponseMessage> ApplyRawAsync(HttpClient client) =>
        client.PostAsJsonAsync("/api/v1/shops", Profile(Unique("Limit")), Json, Ct);

    private static async Task<Guid> ApplyOkAsync(HttpClient client) =>
        (await ReadAsync<ShopManagementDto>(await ApplyRawAsync(client), HttpStatusCode.Created)).Id;

    private static async Task AdminAsync(HttpClient admin, Guid shopId, string action, string? reason = null)
    {
        var response = reason is null
            ? await admin.PostAsync($"/api/v1/admin/shops/{shopId}/{action}", null, Ct)
            : await admin.PostAsJsonAsync($"/api/v1/admin/shops/{shopId}/{action}", new SuspendShopRequest(reason), Json, Ct);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    private static int RetryAfterSeconds(HttpResponseMessage response)
    {
        Assert.True(response.Headers.TryGetValues("Retry-After", out var values), "Retry-After header is missing.");
        return int.Parse(Assert.Single(values), NumberStyles.None, CultureInfo.InvariantCulture);
    }

    [Fact]
    public async Task A_second_application_is_refused_while_one_is_pending()
    {
        host.SkipIfUnavailable();
        using var applicant = await _driver.CustomerAsync();
        await ApplyOkAsync(applicant);

        var second = await ApplyRawAsync(applicant);

        Assert.Equal(HttpStatusCode.Conflict, second.StatusCode);
        Assert.Equal(ShopApplicationErrors.PendingCode, await ProblemCodeAsync(second));
    }

    [Fact]
    public async Task Another_applicant_is_not_affected_by_a_pending_application()
    {
        host.SkipIfUnavailable();
        using var first = await _driver.CustomerAsync();
        using var second = await _driver.CustomerAsync();
        await ApplyOkAsync(first);

        await ApplyOkAsync(second);
    }

    [Fact]
    public async Task The_fourth_submission_in_24_hours_is_refused_with_a_429_and_a_Retry_After_header()
    {
        host.SkipIfUnavailable();
        using var applicant = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        for (var i = 0; i < 3; i++)
        {
            await AdminAsync(admin, await ApplyOkAsync(applicant), "approve");
        }

        var refused = await ApplyRawAsync(applicant);

        Assert.Equal(HttpStatusCode.TooManyRequests, refused.StatusCode);
        Assert.Equal(ShopApplicationErrors.LimitReachedCode, await ProblemCodeAsync(refused));
        var seconds = RetryAfterSeconds(refused);
        Assert.InRange(seconds, 1, ShopApplicationPolicy.MaxRetryAfterSeconds);
    }

    [Fact]
    public async Task A_resubmission_counts_toward_the_same_quota()
    {
        host.SkipIfUnavailable();
        using var applicant = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shopId = await ApplyOkAsync(applicant); // 1: application
        await AdminAsync(admin, shopId, "reject", "Incomplete profile");
        Assert.Equal(HttpStatusCode.OK, (await applicant.PostAsync($"/api/v1/my/shops/{shopId}/resubmit", null, Ct)).StatusCode); // 2
        await AdminAsync(admin, shopId, "reject", "Still incomplete");
        Assert.Equal(HttpStatusCode.OK, (await applicant.PostAsync($"/api/v1/my/shops/{shopId}/resubmit", null, Ct)).StatusCode); // 3
        await AdminAsync(admin, shopId, "reject", "Again");

        var refused = await applicant.PostAsync($"/api/v1/my/shops/{shopId}/resubmit", null, Ct);

        Assert.Equal(HttpStatusCode.TooManyRequests, refused.StatusCode);
        Assert.Equal(ShopApplicationErrors.LimitReachedCode, await ProblemCodeAsync(refused));
        Assert.InRange(RetryAfterSeconds(refused), 1, ShopApplicationPolicy.MaxRetryAfterSeconds);
    }

    [Fact]
    public async Task A_resubmission_is_refused_while_another_application_is_pending_and_the_shop_stays_rejected()
    {
        host.SkipIfUnavailable();
        using var applicant = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var rejected = await ApplyOkAsync(applicant);
        await AdminAsync(admin, rejected, "reject", "Incomplete profile");
        await ApplyOkAsync(applicant); // a new pending application next to the rejected shop

        var refused = await applicant.PostAsync($"/api/v1/my/shops/{rejected}/resubmit", null, Ct);

        Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
        Assert.Equal(ShopApplicationErrors.PendingCode, await ProblemCodeAsync(refused));
        var mine = await ReadAsync<List<ShopManagementDto>>(await applicant.GetAsync("/api/v1/my/shops", Ct));
        Assert.Equal(ShopStatus.Rejected, mine.Single(s => s.Id == rejected).Status);
    }

    [Fact]
    public async Task Reinstating_a_never_approved_shop_is_refused_while_the_owner_has_another_pending_application()
    {
        host.SkipIfUnavailable();
        using var applicant = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var suspended = await ApplyOkAsync(applicant);
        await AdminAsync(admin, suspended, "suspend", "Under review");
        var other = await ApplyOkAsync(applicant);

        var refused = await admin.PostAsync($"/api/v1/admin/shops/{suspended}/reinstate", null, Ct);

        Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
        Assert.Equal(ShopApplicationErrors.ReinstateConflictCode, await ProblemCodeAsync(refused));
        var mine = await ReadAsync<List<ShopManagementDto>>(await applicant.GetAsync("/api/v1/my/shops", Ct));
        Assert.Equal(ShopStatus.Suspended, mine.Single(s => s.Id == suspended).Status);
        Assert.Equal(ShopStatus.PendingApproval, mine.Single(s => s.Id == other).Status);
    }

    [Fact]
    public async Task Reinstating_without_another_pending_application_succeeds_and_does_not_use_up_quota()
    {
        host.SkipIfUnavailable();
        using var applicant = await _driver.CustomerAsync();
        using var admin = await _driver.AdminAsync();
        var shopId = await ApplyOkAsync(applicant); // quota use 1
        await AdminAsync(admin, shopId, "suspend", "Under review");

        await AdminAsync(admin, shopId, "reinstate"); // back to pending, no quota use
        await AdminAsync(admin, shopId, "approve");
        await AdminAsync(admin, await ApplyOkAsync(applicant), "approve"); // quota use 2
        await ApplyOkAsync(applicant); // quota use 3: still allowed, so Reinstate consumed nothing
    }

    [Fact]
    public async Task A_held_applicant_lock_gives_a_503_busy_response_without_partial_writes_and_the_next_request_succeeds()
    {
        host.SkipIfUnavailable();
        var session = await host.SignInAsUserWithRolesAsync(Cicek.Domain.Identity.Portal.Seller, Roles.Customer); // applying for a shop is a seller-portal action
        using var applicant = host.CreateClient();
        applicant.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", session.AccessToken);

        // An independent connection holds the applicant's advisory lock (the same key the application takes) before the request starts.
        await using var blocker = new NpgsqlConnection(host.RequiredSettings.AppConnectionString());
        await blocker.OpenAsync(Ct);
        await using var holder = await blocker.BeginTransactionAsync(Ct);
        await using (var lockCommand = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended('shop_application:' || @id::text, 0))", blocker, holder))
        {
            lockCommand.Parameters.AddWithValue("id", session.User.Id);
            await lockCommand.ExecuteNonQueryAsync(Ct);
        }

        // The request waits for the production lock timeout (5 s) and is then refused; the wait ends only because the lock stays held.
        using var busy = await ApplyRawAsync(applicant);

        Assert.Equal(HttpStatusCode.ServiceUnavailable, busy.StatusCode);
        Assert.Equal("service.busy", await ProblemCodeAsync(busy));
        Assert.True(busy.Headers.Contains("Retry-After"));
        Assert.Equal((0, 0), await CountsAsync(session.User.Id)); // no shop and no submission row, nothing partially committed

        await holder.RollbackAsync(Ct); // the blocking transaction releases the lock
        var next = await ApplyRawAsync(applicant);

        Assert.Equal(HttpStatusCode.Created, next.StatusCode);
        Assert.Equal((1, 1), await CountsAsync(session.User.Id)); // exactly one shop and one submission: the earlier refusal consumed nothing and was not retried
    }

    private async Task<(int Shops, int Submissions)> CountsAsync(Guid userId)
    {
        await using var scope = host.Factory!.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        return (await db.ShopMembers.AsNoTracking().CountAsync(m => m.UserId == userId, Ct),
            await db.ShopSubmissions.AsNoTracking().CountAsync(s => s.ApplicantUserId == userId, Ct));
    }
    [Fact]
    public void Every_error_kind_maps_to_a_non_500_status()
    {
        foreach (var kind in Enum.GetValues<ErrorKind>())
        {
            Assert.NotEqual(500, Cicek.Api.ErrorHandling.ProblemResults.StatusFor(kind));
        }
    }
}
