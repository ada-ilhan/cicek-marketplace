using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Cicek.Application.Auth;
using Cicek.Application.Authorization;
using Cicek.Domain.Identity;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.JsonWebTokens;

namespace Cicek.Api.Tests;

/// <summary>Portal-scoped credentials through the real HTTP pipeline: audiences, admission, lockout, lifetimes and session rows.</summary>
[Collection(ApiCollection.Name)]
public sealed class PortalAuthenticationTests(ApiTestHost host)
{
    private const string MePath = "/api/v1/me";

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private HttpClient ClientWithToken(string token)
    {
        var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    private static string OwnEndpoint(string audience) => audience switch
    {
        TestTokens.CustomerAudience => "/api/v1/me/orders",
        TestTokens.SellerAudience => "/api/v1/my/shops",
        _ => "/api/v1/admin/overview",
    };
    private static StringContent Json(string json) => new(json, Encoding.UTF8, "application/json");

    private async Task<int> SessionCountAsync(string email)
    {
        await using var scope = host.Factory!.Services.CreateAsyncScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<AppUser>>();
        var user = await users.FindByEmailAsync(email);
        if (user is null)
        {
            return 0;
        }

        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions.CountAsync(s => s.UserId == user.Id, Ct);
    }

    private async Task<int> AccessFailedCountAsync(string email)
    {
        await using var scope = host.Factory!.Services.CreateAsyncScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<AppUser>>();
        return await users.GetAccessFailedCountAsync((await users.FindByEmailAsync(email))!);
    }

    private async Task<bool> UserExistsAsync(string email)
    {
        await using var scope = host.Factory!.Services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<UserManager<AppUser>>().FindByEmailAsync(email) is not null;
    }

    // ---- Audience validation: exactly one audience, and it must be a portal audience ---------------------------------

    [Theory]
    [InlineData(TestTokens.CustomerAudience)]
    [InlineData(TestTokens.SellerAudience)]
    [InlineData(TestTokens.AdminAudience)]
    public async Task A_token_with_exactly_one_portal_audience_is_authenticated(string audience)
    {
        host.SkipIfUnavailable();
        using var client = ClientWithToken(TestTokens.Valid(audience, Roles.Administrator, Roles.Customer));

        var response = await client.GetAsync(OwnEndpoint(audience), Ct); // (/me answers 401 itself for an account that does not exist)

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    public static TheoryData<string, string[]> UnacceptableAudiences => new()
    {
        { "none", [] },
        { "legacy", [TestTokens.LegacyAudience] },
        { "unknown", ["cicek-other"] },
        { "wrong case", ["Cicek-Customer"] },
        { "upper case", ["CICEK-ADMIN"] },
        { "padded", ["cicek-customer "] },
        { "empty", [""] },
        { "two portals", [TestTokens.CustomerAudience, TestTokens.SellerAudience] },
        { "customer and admin", [TestTokens.CustomerAudience, TestTokens.AdminAudience] },
        { "duplicate", [TestTokens.AdminAudience, TestTokens.AdminAudience] },
        { "portal plus legacy", [TestTokens.CustomerAudience, TestTokens.LegacyAudience] },
        { "portal plus unknown", [TestTokens.AdminAudience, "cicek-other"] },
    };

    [Theory]
    [MemberData(nameof(UnacceptableAudiences))]
    public async Task A_correctly_signed_token_with_an_unacceptable_audience_is_rejected(string _, string[] audiences)
    {
        host.SkipIfUnavailable();
        var token = TestTokens.Mint(ApiTestHost.SigningKey, DateTime.UtcNow.AddMinutes(5), audiences, [Roles.Administrator]);
        using var client = ClientWithToken(token);

        foreach (var path in new[] { "/api/v1/admin/overview", "/api/v1/me/orders", "/api/v1/my/shops" })
        {
            Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(path, Ct)).StatusCode);
        }
    }

    [Fact]
    public async Task Tokens_that_fail_signature_issuer_lifetime_or_algorithm_checks_are_rejected_whatever_the_audience()
    {
        host.SkipIfUnavailable();
        var valid = TestTokens.Valid(TestTokens.AdminAudience, Roles.Administrator);
        var parts = valid.Split('.');
        var tamperedPayload = Convert.ToBase64String(Encoding.UTF8.GetBytes(
            Encoding.UTF8.GetString(Base64Url(parts[1])).Replace("cicek-admin", "cicek-customer", StringComparison.Ordinal)))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');
        var unsigned = $"{Base64UrlEncode("""{"alg":"none","typ":"JWT"}""")}.{parts[1]}.";

        var candidates = new Dictionary<string, string>
        {
            ["other signing key"] = TestTokens.Mint("a-completely-different-signing-key-0123456789abcdef", DateTime.UtcNow.AddMinutes(5), [TestTokens.AdminAudience], [Roles.Administrator]),
            ["expired"] = TestTokens.Mint(ApiTestHost.SigningKey, DateTime.UtcNow.AddMinutes(-5), [TestTokens.AdminAudience], [Roles.Administrator]),
            ["wrong issuer"] = TestTokens.Mint(ApiTestHost.SigningKey, DateTime.UtcNow.AddMinutes(5), [TestTokens.AdminAudience], [Roles.Administrator], issuer: "someone-else"),
            ["audience swapped after signing"] = $"{parts[0]}.{tamperedPayload}.{parts[2]}",
            ["alg none"] = unsigned,
            ["not a jwt"] = "not-a-jwt",
        };

        using (var control = ClientWithToken(TestTokens.Valid(TestTokens.CustomerAudience, Roles.Customer)))
        {
            // Positive control on the same probe path: without it the rejections below would prove nothing.
            Assert.Equal(HttpStatusCode.OK, (await control.GetAsync("/api/v1/me/orders", Ct)).StatusCode);
        }

        foreach (var (name, token) in candidates)
        {
            using var client = ClientWithToken(token);
            Assert.True(
                (await client.GetAsync("/api/v1/me/orders", Ct)).StatusCode == HttpStatusCode.Unauthorized,
                $"'{name}' was not rejected");
        }
    }

    [Fact]
    public async Task A_stray_audience_setting_cannot_bring_the_legacy_audience_back()
    {
        host.SkipIfUnavailable();
        await using var factory = host.Factory!.WithWebHostBuilder(b => b.UseSetting("Auth:Jwt:Audience", TestTokens.LegacyAudience));
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", TestTokens.Valid(TestTokens.LegacyAudience, Roles.Administrator));
        using var good = factory.CreateClient();
        good.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", TestTokens.Valid(TestTokens.CustomerAudience, Roles.Customer));

        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/v1/me/orders", Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await good.GetAsync("/api/v1/me/orders", Ct)).StatusCode);
    }

    // ---- Issued tokens ---------------------------------------------------------------------------------------------

    [Theory]
    [InlineData(Portal.Customer, TestTokens.CustomerAudience, Roles.Customer)]
    [InlineData(Portal.Seller, TestTokens.SellerAudience, Roles.FloristOwner)]
    [InlineData(Portal.Admin, TestTokens.AdminAudience, Roles.Administrator)]
    [InlineData(Portal.Admin, TestTokens.AdminAudience, Roles.Support)]
    public async Task Login_issues_a_token_with_exactly_the_portal_audience(Portal portal, string audience, string role)
    {
        host.SkipIfUnavailable();
        var session = await host.SignInAsUserWithRolesAsync(portal, role);

        var token = new JsonWebTokenHandler().ReadJsonWebToken(session.AccessToken);

        Assert.Equal([audience], token.Audiences);
        Assert.Equal("cicek-api", token.Issuer);
    }

    [Fact]
    public async Task Administrator_access_tokens_live_at_most_five_minutes_and_other_portals_keep_the_configured_lifetime()
    {
        host.SkipIfUnavailable();
        var handler = new JsonWebTokenHandler();
        var admin = handler.ReadJsonWebToken((await host.SignInAsUserWithRolesAsync(Portal.Admin, Roles.Administrator)).AccessToken);
        var customer = handler.ReadJsonWebToken((await host.SignInAsUserWithRolesAsync(Portal.Customer, Roles.Customer)).AccessToken);
        var seller = handler.ReadJsonWebToken((await host.SignInAsUserWithRolesAsync(Portal.Seller, Roles.Customer)).AccessToken);

        Assert.Equal(TimeSpan.FromMinutes(5), admin.ValidTo - admin.ValidFrom); // the default 10 minutes is capped, not zeroed
        Assert.Equal(TimeSpan.FromMinutes(10), customer.ValidTo - customer.ValidFrom); // the configured default is untouched
        Assert.Equal(TimeSpan.FromMinutes(10), seller.ValidTo - seller.ValidFrom);
    }

    [Fact]
    public async Task The_session_dto_expiry_matches_the_token_expiry_for_the_administrator_portal()
    {
        host.SkipIfUnavailable();
        var session = await host.SignInAsUserWithRolesAsync(Portal.Admin, Roles.Administrator);

        var token = new JsonWebTokenHandler().ReadJsonWebToken(session.AccessToken);

        Assert.True(Math.Abs((session.AccessTokenExpiresAt.UtcDateTime - token.ValidTo).TotalSeconds) < 1);
        Assert.True(session.AccessTokenExpiresAt - DateTimeOffset.UtcNow <= TimeSpan.FromMinutes(5));
    }

    // ---- Admission at login ------------------------------------------------------------------------------------------

    [Theory]
    [InlineData(new[] { Roles.Customer }, "customer", true)]
    [InlineData(new[] { Roles.Customer }, "seller", true)]
    [InlineData(new[] { Roles.FloristOwner }, "seller", true)]
    [InlineData(new[] { Roles.FloristStaff }, "customer", true)]
    [InlineData(new[] { Roles.Customer }, "admin", false)]
    [InlineData(new[] { Roles.FloristOwner }, "admin", false)]
    [InlineData(new[] { Roles.Administrator }, "admin", true)]
    [InlineData(new[] { Roles.Support }, "admin", true)]
    [InlineData(new[] { Roles.Administrator }, "customer", false)]
    [InlineData(new[] { Roles.Administrator }, "seller", false)]
    [InlineData(new[] { Roles.Support }, "customer", false)]
    [InlineData(new[] { Roles.Finance }, "admin", false)]
    [InlineData(new[] { Roles.Finance }, "customer", false)]
    [InlineData(new[] { Roles.Customer, Roles.Administrator }, "customer", false)]
    [InlineData(new[] { Roles.Customer, Roles.Administrator }, "admin", true)]
    public async Task Login_admits_an_account_only_to_portals_its_roles_allow(string[] roles, string portal, bool admitted)
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(roles);
        using var client = host.CreateClient();

        var response = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(email, ApiTestHost.Password, portal), Ct);

        Assert.Equal(admitted ? HttpStatusCode.OK : HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal(admitted ? 1 : 0, await SessionCountAsync(email));
    }

    [Fact]
    public async Task A_correct_password_refused_by_admission_looks_exactly_like_a_wrong_password_and_creates_nothing()
    {
        host.SkipIfUnavailable();
        var customer = await host.CreateUserWithRolesAsync(Roles.Customer);
        var ghost = $"nobody.{Guid.NewGuid():N}@example.com";
        using var client = host.CreateClient();

        var refused = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(customer, ApiTestHost.Password, PortalNames.Admin), Ct);
        var wrong = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(customer, "definitely-wrong-pass", PortalNames.Customer), Ct);
        var unknown = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(ghost, ApiTestHost.Password, PortalNames.Customer), Ct);

        var bodies = new List<string>();
        foreach (var response in new[] { refused, wrong, unknown })
        {
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
            Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
            bodies.Add(NormalizeProblem(await response.Content.ReadAsStringAsync(Ct)));
        }

        Assert.Single(bodies.Distinct());
        Assert.Equal(0, await SessionCountAsync(customer));
        Assert.Contains("auth.invalid_credentials", bodies[0], StringComparison.Ordinal);
    }

    [Fact]
    public async Task Admission_refusals_with_the_correct_password_never_increment_the_lockout_counter()
    {
        host.SkipIfUnavailable();
        var customer = await host.CreateUserWithRolesAsync(Roles.Customer);
        using var client = host.CreateClient();

        for (var i = 0; i < 12; i++) // far more than the lockout threshold
        {
            var response = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(customer, ApiTestHost.Password, PortalNames.Admin), Ct);
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        }

        Assert.Equal(0, await AccessFailedCountAsync(customer));
        var stillWorks = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(customer, ApiTestHost.Password, PortalNames.Customer), Ct);
        Assert.Equal(HttpStatusCode.OK, stillWorks.StatusCode); // not locked out by admission refusals
    }

    [Fact]
    public async Task A_wrong_password_still_increments_the_counter_and_a_correct_one_resets_it()
    {
        host.SkipIfUnavailable();
        var customer = await host.CreateUserWithRolesAsync(Roles.Customer);
        using var client = host.CreateClient();

        await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(customer, "definitely-wrong-pass", PortalNames.Customer), Ct);
        await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(customer, "definitely-wrong-pass", PortalNames.Admin), Ct);
        Assert.Equal(2, await AccessFailedCountAsync(customer));

        var ok = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginCommand(customer, ApiTestHost.Password, PortalNames.Customer), Ct);
        Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        Assert.Equal(0, await AccessFailedCountAsync(customer));
    }

    // ---- Portal wire format -----------------------------------------------------------------------------------------

    public static TheoryData<string> BadPortalJson => new()
    {
        "\"Customer\"", "\"CUSTOMER\"", "\"Admin\"", "\" customer\"", "\"customer \"", "\"customer\\n\"", "\"\"", "\" \"",
        "\"administrator\"", "\"all\"", "\"1\"", "\"cicek-customer\"", "null",
    };

    [Theory]
    [MemberData(nameof(BadPortalJson))]
    public async Task Login_with_an_invalid_portal_is_a_validation_error_with_no_session_row(string portalJson)
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(Roles.Customer);
        using var client = host.CreateClient();

        var response = await client.PostAsync(
            "/api/v1/auth/login", Json($$"""{"email":"{{email}}","password":"{{ApiTestHost.Password}}","portal":{{portalJson}}}"""), Ct);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        using var problem = JsonDocument.Parse(await response.Content.ReadAsStringAsync(Ct));
        Assert.True(problem.RootElement.GetProperty("errors").TryGetProperty("portal", out _));
        Assert.Equal(0, await SessionCountAsync(email));
        Assert.Equal(0, await AccessFailedCountAsync(email));
    }

    [Fact]
    public async Task Login_without_a_portal_field_is_a_validation_error()
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(Roles.Customer);
        using var client = host.CreateClient();

        var response = await client.PostAsync("/api/v1/auth/login", Json($$"""{"email":"{{email}}","password":"{{ApiTestHost.Password}}"}"""), Ct);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal(0, await SessionCountAsync(email));
    }

    [Theory]
    [InlineData("1")]
    [InlineData("[\"customer\"]")]
    [InlineData("{}")]
    [InlineData("true")]
    public async Task A_portal_of_the_wrong_json_type_is_rejected_without_credentials_or_sessions(string portalJson)
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(Roles.Customer);
        using var client = host.CreateClient();

        var response = await client.PostAsync(
            "/api/v1/auth/login", Json($$"""{"email":"{{email}}","password":"{{ApiTestHost.Password}}","portal":{{portalJson}}}"""), Ct);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal(0, await SessionCountAsync(email));
        Assert.Equal(0, await AccessFailedCountAsync(email));
    }

    // ---- Registration ------------------------------------------------------------------------------------------------

    [Theory]
    [InlineData("customer", Roles.Customer)]
    [InlineData("seller", Roles.Customer)]
    public async Task Registration_creates_an_ordinary_identity_and_a_session_for_the_requested_portal(string portal, string role)
    {
        host.SkipIfUnavailable();
        var email = $"reg.{Guid.NewGuid():N}@example.com";
        using var client = host.CreateClient();

        var response = await client.PostAsJsonAsync("/api/v1/auth/register", new RegisterCustomerCommand(email, ApiTestHost.Password, portal), Ct);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var session = (await response.Content.ReadFromJsonAsync<AuthSessionDto>(Ct))!;
        Assert.Equal([role], session.User.Roles);
        var expectedAudience = portal == "seller" ? TestTokens.SellerAudience : TestTokens.CustomerAudience;
        Assert.Equal([expectedAudience], new JsonWebTokenHandler().ReadJsonWebToken(session.AccessToken).Audiences);
        Assert.Equal(1, await SessionCountAsync(email));
    }

    [Theory]
    [InlineData("admin")]
    [InlineData("Customer")]
    [InlineData("")]
    [InlineData("all")]
    public async Task Registration_for_a_portal_that_cannot_register_creates_no_user_and_no_session(string portal)
    {
        host.SkipIfUnavailable();
        var email = $"reg.{Guid.NewGuid():N}@example.com";
        using var client = host.CreateClient();

        var response = await client.PostAsJsonAsync("/api/v1/auth/register", new RegisterCustomerCommand(email, ApiTestHost.Password, portal), Ct);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        using var problem = JsonDocument.Parse(await response.Content.ReadAsStringAsync(Ct));
        Assert.True(problem.RootElement.GetProperty("errors").TryGetProperty("portal", out _));
        Assert.False(await UserExistsAsync(email));
    }

    [Fact]
    public async Task A_duplicate_registration_creates_no_second_session()
    {
        host.SkipIfUnavailable();
        var email = $"reg.{Guid.NewGuid():N}@example.com";
        using var client = host.CreateClient();
        var first = await client.PostAsJsonAsync("/api/v1/auth/register", new RegisterCustomerCommand(email, ApiTestHost.Password, "customer"), Ct);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);

        var second = await client.PostAsJsonAsync("/api/v1/auth/register", new RegisterCustomerCommand(email, ApiTestHost.Password, "seller"), Ct);

        Assert.Equal(HttpStatusCode.Conflict, second.StatusCode);
        Assert.Equal(1, await SessionCountAsync(email));
    }

    // ---- Refresh and logout over HTTP --------------------------------------------------------------------------------

    [Fact]
    public async Task A_refresh_token_works_only_for_the_portal_it_was_issued_for_and_the_wrong_attempt_does_not_revoke_it()
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(Roles.Customer);
        var session = await host.LoginAsync(email, Portal.Customer);
        using var client = host.CreateClient();

        foreach (var wrong in new[] { "seller", "admin" })
        {
            var refused = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(session.RefreshToken, wrong), Ct);
            Assert.Equal(HttpStatusCode.Unauthorized, refused.StatusCode);
        }

        var ok = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(session.RefreshToken, "customer"), Ct);
        Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        var refreshed = (await ok.Content.ReadFromJsonAsync<AuthSessionDto>(Ct))!;
        Assert.Equal([TestTokens.CustomerAudience], new JsonWebTokenHandler().ReadJsonWebToken(refreshed.AccessToken).Audiences);
    }

    [Fact]
    public async Task Replaying_a_rotated_token_for_another_portal_revokes_the_family()
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(Roles.Customer);
        var session = await host.LoginAsync(email, Portal.Customer);
        using var client = host.CreateClient();
        var first = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(session.RefreshToken, "customer"), Ct);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        var rotated = (await first.Content.ReadFromJsonAsync<AuthSessionDto>(Ct))!;

        var replay = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(session.RefreshToken, "seller"), Ct);
        var successor = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(rotated.RefreshToken, "customer"), Ct);

        Assert.Equal(HttpStatusCode.Unauthorized, replay.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, successor.StatusCode);
    }

    [Fact]
    public async Task Customer_and_seller_sessions_of_one_account_are_independent_families()
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(Roles.Customer);
        var customer = await host.LoginAsync(email, Portal.Customer);
        var seller = await host.LoginAsync(email, Portal.Seller);
        using var client = host.CreateClient();

        var logout = await client.PostAsJsonAsync("/api/v1/auth/logout", new LogoutCommand(customer.RefreshToken), Ct);

        Assert.Equal(HttpStatusCode.NoContent, logout.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized,
            (await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(customer.RefreshToken, "customer"), Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.OK,
            (await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(seller.RefreshToken, "seller"), Ct)).StatusCode);
    }

    [Fact]
    public async Task Logout_is_possession_based_and_silent_for_an_unknown_token()
    {
        host.SkipIfUnavailable();
        using var client = host.CreateClient();

        var response = await client.PostAsJsonAsync("/api/v1/auth/logout", new LogoutCommand(new string('a', 43)), Ct);

        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
    }

    [Fact]
    public async Task A_demoted_account_loses_its_family_at_the_next_refresh()
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(Roles.Administrator);
        var session = await host.LoginAsync(email, Portal.Admin);
        await using (var scope = host.Factory!.Services.CreateAsyncScope())
        {
            var users = scope.ServiceProvider.GetRequiredService<UserManager<AppUser>>();
            var user = (await users.FindByEmailAsync(email))!;
            Assert.True((await users.RemoveFromRoleAsync(user, Roles.Administrator)).Succeeded);
            Assert.True((await users.AddToRoleAsync(user, Roles.Customer)).Succeeded);
        }

        using var client = host.CreateClient();
        var refreshed = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(session.RefreshToken, "admin"), Ct);
        var again = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(session.RefreshToken, "admin"), Ct);

        Assert.Equal(HttpStatusCode.Unauthorized, refreshed.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, again.StatusCode);
    }

    private static string NormalizeProblem(string json)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        return string.Join('|', root.GetProperty("status").GetInt32(), root.GetProperty("title").GetString(), root.GetProperty("code").GetString(),
            root.TryGetProperty("detail", out var detail) ? detail.GetString() : "");
    }

    private static byte[] Base64Url(string value)
    {
        var padded = value.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(padded.PadRight(padded.Length + ((4 - (padded.Length % 4)) % 4), '='));
    }

    private static string Base64UrlEncode(string value) =>
        Convert.ToBase64String(Encoding.UTF8.GetBytes(value)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
