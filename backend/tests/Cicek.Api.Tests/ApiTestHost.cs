using System.Net.Http.Json;
using Cicek.Application.Auth;
using Cicek.Domain.Identity;
using Cicek.Infrastructure.Identity;
using Cicek.Tests.Shared;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;

namespace Cicek.Api.Tests;

/// <summary>
/// The real API (WebApplicationFactory) connected to the PostgreSQL TEST database as the least-privilege runtime
/// user, after the production deployment sequence has run against a clean schema.
/// </summary>
public sealed class ApiTestHost : IAsyncLifetime
{
    public const string SigningKey = "test-signing-key-for-integration-tests-only-0123456789";
    public const string Password = "correct-horse-battery";

    private readonly PostgresTestDatabase _database = new();

    public string MediaDirectory { get; } = Path.Combine(Path.GetTempPath(), "cicek-tests-media-" + Guid.NewGuid().ToString("N"));

    public WebApplicationFactory<Program>? Factory { get; private set; }

    public PostgresTestSettings RequiredSettings => _database.RequiredSettings;

    public void SkipIfUnavailable() => _database.SkipIfUnavailable();

    public async ValueTask InitializeAsync()
    {
        await _database.InitializeAsync();
        if (_database.Settings is null)
        {
            return;
        }

        var settings = _database.Settings.AppConfiguration();
        settings["Auth:Jwt:SigningKey"] = SigningKey;
        settings["RateLimiting:AuthPermitsPerMinute"] = "10000";
        settings["RateLimiting:GlobalPermitsPerMinute"] = "100000";
        settings["RateLimiting:UploadPermitsPerMinute"] = "10000"; // all test clients share one address; the limiter itself has its own tests
        settings["RateLimiting:ShopApplicationPermitsPer10Minutes"] = "100000"; // same reason; the shop-application limiter has its own tests
        settings["Marketplace:Currency"] = "AZN"; // the market defaults (explicit multi-currency behaviour is covered by Money/PostgreSQL tests)
        settings["Marketplace:TimeZone"] = "Asia/Baku";
        settings["Marketplace:AllowAnyExternalImageHost"] = "true";
        settings["Media:Provider"] = "Local";
        settings["Media:LocalPath"] = MediaDirectory;
        settings["Marketplace:DeliveryFeePerOrder"] = "30";
        settings["Marketplace:DefaultCommissionRateBps"] = "1500";
        Factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Testing");
            foreach (var (key, value) in settings)
            {
                builder.UseSetting(key, value);
            }
        });
    }

    public async ValueTask DisposeAsync()
    {
        if (Factory is not null)
        {
            await Factory.DisposeAsync();
        }

        await _database.DisposeAsync();
        try
        {
            if (Directory.Exists(MediaDirectory))
            {
                Directory.Delete(MediaDirectory, recursive: true);
            }
        }
        catch (IOException)
        {
            // best effort cleanup of the temporary image folder
        }
    }

    public HttpClient CreateClient() => Factory!.CreateClient();

    /// <summary>Creates a user with the given roles directly in the store and returns the sign-in email.</summary>
    public async Task<string> CreateUserWithRolesAsync(params string[] roles)
    {
        var email = $"user.{Guid.NewGuid():N}@example.com";
        await using var scope = Factory!.Services.CreateAsyncScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<AppUser>>();
        var user = new AppUser { UserName = email, Email = email, CreatedAt = DateTimeOffset.UtcNow };
        Assert.True((await users.CreateAsync(user, Password)).Succeeded);
        if (roles.Length > 0)
        {
            Assert.True((await users.AddToRolesAsync(user, roles)).Succeeded);
        }

        return email;
    }

    /// <summary>Signs in through the API at an explicit portal; the portal must admit the account.</summary>
    public async Task<AuthSessionDto> LoginAsync(string email, Portal portal)
    {
        using var client = CreateClient();
        var response = await client.PostAsJsonAsync(
            "/api/v1/auth/login", new LoginCommand(email, Password, PortalNames.ToWire(portal)), TestContext.Current.CancellationToken);
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<AuthSessionDto>(TestContext.Current.CancellationToken))!;
    }

    /// <summary>
    /// Creates a user with the given roles and signs in at the one portal that admits them (administrators and support staff at
    /// the admin portal, everyone else at the customer portal). The expectation is written out here, not taken from production.
    /// </summary>
    public async Task<AuthSessionDto> SignInAsUserWithRolesAsync(params string[] roles) =>
        await LoginAsync(await CreateUserWithRolesAsync(roles), DefaultPortalFor(roles));

    /// <summary>Same as <see cref="SignInAsUserWithRolesAsync(string[])"/> but at an explicit portal.</summary>
    public async Task<AuthSessionDto> SignInAsUserWithRolesAsync(Portal portal, params string[] roles) =>
        await LoginAsync(await CreateUserWithRolesAsync(roles), portal);

    public static Portal DefaultPortalFor(IReadOnlyCollection<string> roles) =>
        roles.Contains("Administrator") || roles.Contains("Support") ? Portal.Admin : Portal.Customer;

    /// <summary>
    /// A client that behaves like the product's three portals sharing one test identity: it holds one session per portal that
    /// admits the account and attaches the matching access token by request path (see <see cref="PortalRoutingHandler"/>).
    /// An account that no portal admits (Finance) gets a minted administrator-audience token instead, so permission checks for
    /// such roles stay testable even though they can no longer sign in.
    /// </summary>
    public async Task<(HttpClient Client, AuthSessionDto? Session)> CreatePortalClientAsync(params string[] roles)
    {
        var tokens = new Dictionary<Portal, string>();
        AuthSessionDto? first = null;
        if (roles.Contains("Administrator") || roles.Contains("Support"))
        {
            var email = await CreateUserWithRolesAsync(roles);
            first = await LoginAsync(email, Portal.Admin);
            tokens[Portal.Admin] = first.AccessToken;
        }
        else if (roles.Contains("Customer") || roles.Contains("FloristOwner") || roles.Contains("FloristStaff"))
        {
            var email = await CreateUserWithRolesAsync(roles);
            first = await LoginAsync(email, Portal.Customer);
            tokens[Portal.Customer] = first.AccessToken;
            tokens[Portal.Seller] = (await LoginAsync(email, Portal.Seller)).AccessToken;
        }
        else
        {
            tokens[Portal.Admin] = TestTokens.Valid(TestTokens.AdminAudience, roles);
        }

        return (Factory!.CreateDefaultClient(new PortalRoutingHandler(tokens)), first);
    }

    /// <summary>
    /// A client that sends the access token of ONE portal on every request, whatever the path. It exists for deliberate
    /// cross-portal negative tests: the caller names the portal whose credential is presented, the account must be admitted at
    /// that portal (a real sign-in), and nothing is chosen on the caller's behalf.
    /// </summary>
    public async Task<HttpClient> CreateClientWithCredentialOfAsync(Portal credentialPortal, params string[] roles)
    {
        var session = await LoginAsync(await CreateUserWithRolesAsync(roles), credentialPortal);
        return Factory!.CreateDefaultClient(new FixedCredentialHandler(session.AccessToken));
    }
}

/// <summary>
/// Attaches the access token of the portal that owns the request path. The routing table is test-owned and independent of the
/// production endpoint metadata: <c>/api/v1/admin/**</c> is the administrator portal, <c>/api/v1/my/**</c> and <c>POST /api/v1/shops</c>
/// are the seller portal, everything else the customer portal. There is deliberately NO fallback to some other held session: a
/// request whose owning portal has no session in this client fails the test loudly, so a test can never pass (or fail) because
/// a credential was silently substituted. A cross-portal negative test must say so with
/// <see cref="ApiTestHost.CreateClientWithCredentialOfAsync"/>.
/// </summary>
internal sealed class PortalRoutingHandler(IReadOnlyDictionary<Portal, string> tokens) : DelegatingHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var path = request.RequestUri!.AbsolutePath;
        var wanted =
            path.StartsWith("/api/v1/admin/", StringComparison.Ordinal) ? Portal.Admin
            : path.StartsWith("/api/v1/my/", StringComparison.Ordinal)
              || (request.Method == HttpMethod.Post && path == "/api/v1/shops") ? Portal.Seller
            : Portal.Customer;

        if (!tokens.TryGetValue(wanted, out var token))
        {
            throw new InvalidOperationException(
                $"This test client holds no {wanted} session for {request.Method} {path}. Use a client whose account is admitted at that portal, " +
                "or CreateClientWithCredentialOfAsync to present another portal's credential on purpose.");
        }

        request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
        return base.SendAsync(request, cancellationToken);
    }
}

/// <summary>Presents one fixed access token on every request (see <see cref="ApiTestHost.CreateClientWithCredentialOfAsync"/>).</summary>
internal sealed class FixedCredentialHandler(string accessToken) : DelegatingHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", accessToken);
        return base.SendAsync(request, cancellationToken);
    }
}

[CollectionDefinition(Name)]
public sealed class ApiCollection : ICollectionFixture<ApiTestHost>
{
    public const string Name = "Api+PostgreSQL";
}
