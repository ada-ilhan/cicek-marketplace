using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Cicek.Application.Auth;
using Cicek.Application.Authorization;
using Cicek.Application.SystemStatus;

namespace Cicek.Api.Tests;

/// <summary>Role/permission matrix and token handling through the real HTTP pipeline (PostgreSQL-backed).</summary>
[Collection(ApiCollection.Name)]
public sealed class AuthorizationTests(ApiTestHost host)
{
    private const string StatusPath = "/api/v1/admin/system/status";

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private HttpClient ClientWithToken(string token)
    {
        var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    [Theory]
    [InlineData("/api/v1/me")]
    [InlineData(StatusPath)]
    public async Task Anonymous_requests_to_protected_endpoints_get_401_problem_details(string path)
    {
        host.SkipIfUnavailable();
        using var client = host.CreateClient();

        var response = await client.GetAsync(path, Ct);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
    }

    [Theory]
    [InlineData(Roles.Customer, HttpStatusCode.Forbidden)]
    [InlineData(Roles.FloristOwner, HttpStatusCode.Forbidden)]
    [InlineData(Roles.FloristStaff, HttpStatusCode.Forbidden)]
    [InlineData(Roles.Finance, HttpStatusCode.Forbidden)]
    [InlineData(Roles.Support, HttpStatusCode.OK)]
    [InlineData(Roles.Administrator, HttpStatusCode.OK)]
    public async Task System_status_requires_the_status_permission(string role, HttpStatusCode expected)
    {
        host.SkipIfUnavailable();
        // Administrator and Support sign in at the admin portal; the ordinary roles sign in at the customer portal (a real,
        // portal-forbidden credential); Finance is admitted nowhere, so only a minted credential can reach the permission check.
        var token = role == Roles.Finance
            ? TestTokens.Valid(TestTokens.AdminAudience, role)
            : (await host.SignInAsUserWithRolesAsync(role)).AccessToken;
        using var client = ClientWithToken(token);

        var response = await client.GetAsync(StatusPath, Ct);

        Assert.Equal(expected, response.StatusCode);
    }

    [Theory]
    [InlineData(Roles.Customer)]
    [InlineData(Roles.FloristOwner)]
    [InlineData(Roles.FloristStaff)]
    [InlineData(Roles.Finance)]
    public async Task Admin_portal_credential_without_the_permission_gets_the_generic_forbidden_not_a_portal_error(string role)
    {
        host.SkipIfUnavailable();
        using var client = ClientWithToken(TestTokens.Valid(TestTokens.AdminAudience, role));

        var response = await client.GetAsync(StatusPath, Ct);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.NotEqual("auth.portal_forbidden", await MarketplaceCode(response));
    }

    [Theory]
    [InlineData(TestTokens.CustomerAudience)]
    [InlineData(TestTokens.SellerAudience)]
    public async Task Administrator_role_in_a_non_admin_portal_credential_is_refused_with_portal_forbidden(string audience)
    {
        host.SkipIfUnavailable();
        using var client = ClientWithToken(TestTokens.Valid(audience, Roles.Administrator));

        var response = await client.GetAsync(StatusPath, Ct);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Equal("auth.portal_forbidden", await MarketplaceCode(response));
    }

    private static async Task<string?> MarketplaceCode(HttpResponseMessage response)
    {
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(Ct));
        return doc.RootElement.TryGetProperty("code", out var code) ? code.GetString() : null;
    }

    [Fact]
    public async Task Administrator_sees_database_status_without_connection_details()
    {
        host.SkipIfUnavailable();
        var session = await host.SignInAsUserWithRolesAsync(Roles.Administrator);
        using var client = ClientWithToken(session.AccessToken);

        var body = await client.GetStringAsync(StatusPath, Ct);
        var status = JsonSerializer.Deserialize<SystemStatusDto>(body, JsonSerializerOptions.Web)!;

        Assert.True(status.Database.IsReachable);
        Assert.Empty(status.Database.PendingMigrations);
        Assert.DoesNotContain("Password", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Data Source", body, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Me_returns_roles_and_derived_permissions()
    {
        host.SkipIfUnavailable();
        var session = await host.SignInAsUserWithRolesAsync(Roles.Support);
        using var client = ClientWithToken(session.AccessToken);

        var me = await client.GetFromJsonAsync<CurrentUserDto>("/api/v1/me", Ct);

        Assert.Equal([Roles.Support], me!.Roles);
        Assert.Equal([Permissions.AdminOverviewRead, Permissions.OrdersRead, Permissions.SystemStatusRead, Permissions.UsersRead], me.Permissions);
    }

    [Fact]
    public async Task Token_signed_with_another_key_is_rejected()
    {
        host.SkipIfUnavailable();
        var forged = CreateToken("a-completely-different-signing-key-0123456789abcdef", DateTime.UtcNow.AddMinutes(5), Roles.Administrator);
        using var client = ClientWithToken(forged);

        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(StatusPath, Ct)).StatusCode);
    }

    [Fact]
    public async Task Expired_token_is_rejected()
    {
        host.SkipIfUnavailable();
        var expired = CreateToken(ApiTestHost.SigningKey, DateTime.UtcNow.AddMinutes(-5), Roles.Administrator);
        using var client = ClientWithToken(expired);

        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(StatusPath, Ct)).StatusCode);
    }

    [Fact]
    public async Task Registration_login_refresh_reuse_and_logout_flow()
    {
        host.SkipIfUnavailable();
        using var client = host.CreateClient();
        var email = $"flow.{Guid.NewGuid():N}@example.com";

        var registered = await client.PostAsJsonAsync("/api/v1/auth/register", new RegisterCustomerCommand(email, ApiTestHost.Password, PortalNames.Customer), Ct);
        Assert.Equal(HttpStatusCode.OK, registered.StatusCode);
        Assert.Equal("no-store", registered.Headers.CacheControl?.ToString());
        var session = (await registered.Content.ReadFromJsonAsync<AuthSessionDto>(Ct))!;
        Assert.Equal([Roles.Customer], session.User.Roles);

        var duplicate = await client.PostAsJsonAsync("/api/v1/auth/register", new RegisterCustomerCommand(email, ApiTestHost.Password, PortalNames.Customer), Ct);
        Assert.Equal(HttpStatusCode.Conflict, duplicate.StatusCode);

        var refreshed = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(session.RefreshToken, PortalNames.Customer), Ct);
        Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
        var rotated = (await refreshed.Content.ReadFromJsonAsync<AuthSessionDto>(Ct))!;

        var logout = await client.PostAsJsonAsync("/api/v1/auth/logout", new LogoutCommand(rotated.RefreshToken), Ct);
        Assert.Equal(HttpStatusCode.NoContent, logout.StatusCode);

        var afterLogout = await client.PostAsJsonAsync("/api/v1/auth/refresh", new RefreshTokensCommand(rotated.RefreshToken, PortalNames.Customer), Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, afterLogout.StatusCode);
    }

    [Fact]
    public async Task Invalid_registration_returns_field_errors()
    {
        host.SkipIfUnavailable();
        using var client = host.CreateClient();

        var response = await client.PostAsJsonAsync("/api/v1/auth/register", new RegisterCustomerCommand("nope", "short", PortalNames.Customer), Ct);
        using var problem = JsonDocument.Parse(await response.Content.ReadAsStringAsync(Ct));

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        var errors = problem.RootElement.GetProperty("errors");
        Assert.True(errors.TryGetProperty("email", out _));
        Assert.True(errors.TryGetProperty("password", out _));
    }

    [Fact]
    public async Task Health_endpoints_report_live_and_ready()
    {
        host.SkipIfUnavailable();
        using var client = host.CreateClient();

        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health/live", Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health/ready", Ct)).StatusCode);
    }

    private static string CreateToken(string key, DateTime expires, params string[] roles) =>
        TestTokens.Mint(key, expires, [TestTokens.AdminAudience], roles);
}
