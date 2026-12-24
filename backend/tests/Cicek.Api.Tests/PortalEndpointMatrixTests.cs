using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Cicek.Api.Auth;
using Cicek.Application.Authorization;
using Cicek.Domain.Identity;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;

namespace Cicek.Api.Tests;

/// <summary>
/// Default-deny and portal classification of every endpoint, evaluated against the real <see cref="EndpointDataSource"/> metadata
/// (what the authorization middleware actually sees: group, endpoint and convention metadata combined). The expected
/// classification below is authored here, from the product's portal map, and is deliberately not derived from the production
/// extension methods: a new or changed endpoint has to be classified here too, or the test fails.
/// </summary>
[Collection(ApiCollection.Name)]
public sealed class PortalEndpointMatrixTests(ApiTestHost host)
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    /// <summary>The complete set of endpoints that may be called without a credential. Pinned: adding one is a deliberate act.</summary>
    private static readonly string[] AnonymousEndpoints =
    [
        "POST /api/v1/auth/register",
        "POST /api/v1/auth/login",
        "POST /api/v1/auth/refresh",
        "POST /api/v1/auth/logout",
        "GET /api/v1/categories",
        "GET /api/v1/shops",
        "GET /api/v1/shops/{slug}",
        "GET /api/v1/products",
        "GET /api/v1/products/{productId:guid}",
        "GET /api/v1/media/{id:guid}",
        "ANY /health/live",
        "ANY /health/ready",
    ];

    private static readonly Portal[] AllPortals = [Portal.Customer, Portal.Seller, Portal.Admin];

    /// <summary>Expected portal set of a protected endpoint, from its method and route. Null means "nobody classified this".</summary>
    private static Portal[]? ExpectedPortals(string method, string route)
    {
        if (route.StartsWith("/api/v1/admin/", StringComparison.Ordinal))
        {
            return [Portal.Admin];
        }

        if (route.StartsWith("/api/v1/my/", StringComparison.Ordinal) || (method == "POST" && route == "/api/v1/shops"))
        {
            return [Portal.Seller];
        }

        if (route == "/api/v1/cart" || route.StartsWith("/api/v1/cart/", StringComparison.Ordinal)
            || route == "/api/v1/checkout" || route == "/api/v1/me/orders" || route.StartsWith("/api/v1/me/orders/", StringComparison.Ordinal))
        {
            return [Portal.Customer];
        }

        return route == "/api/v1/me" ? AllPortals : null;
    }

    private sealed record Described(string Method, string Route, RouteEndpoint Endpoint)
    {
        public string Key => $"{Method} {Route}";
    }

    private List<Described> Endpoints() =>
        host.Factory!.Services.GetRequiredService<EndpointDataSource>().Endpoints
            .OfType<RouteEndpoint>()
            .SelectMany(e =>
            {
                var methods = e.Metadata.GetMetadata<HttpMethodMetadata>()?.HttpMethods;
                return methods is { Count: > 0 }
                    ? methods.Select(m => new Described(m, e.RoutePattern.RawText!, e))
                    : [new Described("ANY", e.RoutePattern.RawText!, e)];
            })
            .ToList();

    [Fact]
    public void The_anonymous_endpoint_set_is_exactly_the_pinned_set()
    {
        host.SkipIfUnavailable();

        var actual = Endpoints().Where(e => e.Endpoint.Metadata.GetMetadata<IAllowAnonymous>() is not null).Select(e => e.Key).Order().ToArray();

        Assert.Equal(AnonymousEndpoints.Order().ToArray(), actual);
    }

    [Fact]
    public void An_anonymous_endpoint_carries_no_authorization_requirement()
    {
        host.SkipIfUnavailable();

        var contradictions = Endpoints()
            .Where(e => e.Endpoint.Metadata.GetMetadata<IAllowAnonymous>() is not null && e.Endpoint.Metadata.GetOrderedMetadata<IAuthorizeData>().Count > 0)
            .Select(e => e.Key)
            .ToList();

        Assert.Empty(contradictions);
    }

    [Fact]
    public async Task Every_protected_endpoint_requires_exactly_its_classified_portals()
    {
        host.SkipIfUnavailable();
        var provider = host.Factory!.Services.GetRequiredService<IAuthorizationPolicyProvider>();
        var problems = new List<string>();
        var checkedCount = 0;

        foreach (var endpoint in Endpoints().Where(e => e.Endpoint.Metadata.GetMetadata<IAllowAnonymous>() is null))
        {
            var expected = ExpectedPortals(endpoint.Method, endpoint.Route);
            if (expected is null)
            {
                problems.Add($"{endpoint.Key}: protected but not classified by this test");
                continue;
            }

            var authorizeData = endpoint.Endpoint.Metadata.GetOrderedMetadata<IAuthorizeData>();
            var combined = await AuthorizationPolicy.CombineAsync(provider, authorizeData, endpoint.Endpoint.Metadata.GetOrderedMetadata<AuthorizationPolicy>());
            if (combined is null)
            {
                problems.Add($"{endpoint.Key}: no authorization metadata (left to the default-deny fallback)");
                continue;
            }

            var portalRequirements = combined.Requirements.OfType<PortalRequirement>().ToList();
            if (portalRequirements.Count == 0)
            {
                problems.Add($"{endpoint.Key}: no portal requirement");
                continue;
            }

            // Requirements are ANDed, so the accepted portals are the intersection of every portal requirement.
            var accepted = portalRequirements.Select(r => (IEnumerable<Portal>)r.Portals).Aggregate((a, b) => a.Intersect(b)).Order().ToArray();
            if (!accepted.SequenceEqual(expected.Order()))
            {
                problems.Add($"{endpoint.Key}: accepts [{string.Join(",", accepted)}], expected [{string.Join(",", expected.Order())}]");
            }

            if (!combined.Requirements.OfType<Microsoft.AspNetCore.Authorization.Infrastructure.DenyAnonymousAuthorizationRequirement>().Any())
            {
                problems.Add($"{endpoint.Key}: does not require an authenticated user");
            }

            if (endpoint.Route.StartsWith("/api/v1/admin/", StringComparison.Ordinal) && !combined.Requirements.OfType<PermissionRequirement>().Any())
            {
                problems.Add($"{endpoint.Key}: administrator endpoint without a permission requirement");
            }

            checkedCount++;
        }

        Assert.Empty(problems);
        Assert.True(checkedCount >= 40, $"Only {checkedCount} protected endpoints were found; the endpoint source looks incomplete.");
    }

    [Fact]
    public async Task The_default_policy_and_the_unclassified_policy_deny_everyone()
    {
        host.SkipIfUnavailable();
        var provider = host.Factory!.Services.GetRequiredService<IAuthorizationPolicyProvider>();

        foreach (var policy in new[] { await provider.GetDefaultPolicyAsync(), (await provider.GetPolicyAsync(PortalDefaults.DenyUnclassifiedPolicy))! })
        {
            var requirement = Assert.Single(policy.Requirements.OfType<PortalRequirement>());
            Assert.Empty(requirement.Portals); // an empty portal set never succeeds
        }
    }

    [Fact]
    public void Every_portal_has_exactly_one_audience_and_the_literals_are_the_documented_ones()
    {
        Assert.All(Enum.GetValues<Portal>(), portal =>
        {
            Assert.True(PortalAudiences.TryGetPortal(PortalAudiences.For(portal), out var back));
            Assert.Equal(portal, back);
        });
        Assert.Equal([TestTokens.CustomerAudience, TestTokens.SellerAudience, TestTokens.AdminAudience], Enum.GetValues<Portal>().Select(PortalAudiences.For));
    }

    [Fact]
    public void The_default_deny_convention_marks_only_endpoints_nobody_classified()
    {
        var unclassified = new RouteEndpointBuilder(null, Microsoft.AspNetCore.Routing.Patterns.RoutePatternFactory.Parse("/x"), 0);
        var anonymous = new RouteEndpointBuilder(null, Microsoft.AspNetCore.Routing.Patterns.RoutePatternFactory.Parse("/y"), 0);
        anonymous.Metadata.Add(new AllowAnonymousAttribute());
        var protectedEndpoint = new RouteEndpointBuilder(null, Microsoft.AspNetCore.Routing.Patterns.RoutePatternFactory.Parse("/z"), 0);
        protectedEndpoint.Metadata.Add(new AuthorizeAttribute("something"));

        foreach (var builder in new[] { unclassified, anonymous, protectedEndpoint })
        {
            PortalDefaults.ApplyDenyIfUnclassified(builder);
        }

        Assert.Equal(PortalDefaults.DenyUnclassifiedPolicy, Assert.Single(unclassified.Metadata.OfType<IAuthorizeData>()).Policy);
        Assert.Empty(anonymous.Metadata.OfType<IAuthorizeData>());
        Assert.Equal("something", Assert.Single(protectedEndpoint.Metadata.OfType<IAuthorizeData>()).Policy);
    }

    // ---- Real credentials against one endpoint of each family ---------------------------------------------------------

    private HttpClient ClientWithToken(string token)
    {
        var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    private static async Task<string?> CodeOf(HttpResponseMessage response)
    {
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(Ct));
        return doc.RootElement.TryGetProperty("code", out var code) ? code.GetString() : null;
    }

    public static TheoryData<string, string, string[]> Families => new()
    {
        { "/api/v1/me/orders", TestTokens.CustomerAudience, [TestTokens.CustomerAudience] },
        { "/api/v1/cart", TestTokens.CustomerAudience, [TestTokens.CustomerAudience] },
        { "/api/v1/my/shops", TestTokens.SellerAudience, [TestTokens.SellerAudience] },
        { "/api/v1/admin/overview", TestTokens.AdminAudience, [TestTokens.AdminAudience] },
        { "/api/v1/admin/system/status", TestTokens.AdminAudience, [TestTokens.AdminAudience] },
    };

    [Theory]
    [MemberData(nameof(Families))]
    public async Task A_credential_for_another_portal_is_refused_with_portal_forbidden_even_when_the_role_would_allow_it(
        string path, string ownAudience, string[] accepted)
    {
        host.SkipIfUnavailable();
        // Every role at once, so that nothing but the audience can explain a refusal.
        string[] roles = [Roles.Administrator, Roles.Support, Roles.Customer, Roles.FloristOwner];

        foreach (var audience in new[] { TestTokens.CustomerAudience, TestTokens.SellerAudience, TestTokens.AdminAudience }.Except(accepted))
        {
            using var client = ClientWithToken(TestTokens.Valid(audience, roles));
            var response = await client.GetAsync(path, Ct);

            Assert.True(response.StatusCode == HttpStatusCode.Forbidden, $"{path} with {audience}: {(int)response.StatusCode}");
            Assert.Equal("auth.portal_forbidden", await CodeOf(response));
            Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
            var body = await response.Content.ReadAsStringAsync(Ct);
            Assert.DoesNotContain(ownAudience, body, StringComparison.Ordinal); // the required portal is not disclosed
        }
    }

    [Theory]
    [MemberData(nameof(Families))]
    public async Task The_matching_portal_credential_is_not_refused_by_the_portal_check(string path, string ownAudience, string[] _)
    {
        host.SkipIfUnavailable();
        using var client = ClientWithToken(TestTokens.Valid(ownAudience, Roles.Administrator, Roles.Customer, Roles.FloristOwner));

        var response = await client.GetAsync(path, Ct);

        Assert.NotEqual(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.True((int)response.StatusCode < 500 && response.StatusCode != HttpStatusCode.NotFound, $"{path} answered {(int)response.StatusCode}");
        if (response.StatusCode == HttpStatusCode.Forbidden)
        {
            Assert.NotEqual("auth.portal_forbidden", await CodeOf(response));
        }
    }

    [Theory]
    [InlineData(TestTokens.CustomerAudience)]
    [InlineData(TestTokens.SellerAudience)]
    [InlineData(TestTokens.AdminAudience)]
    public async Task Me_accepts_a_credential_of_every_portal(string audience)
    {
        host.SkipIfUnavailable();
        var portal = audience == TestTokens.AdminAudience ? Portal.Admin : audience == TestTokens.SellerAudience ? Portal.Seller : Portal.Customer;
        var email = await host.CreateUserWithRolesAsync(portal == Portal.Admin ? Roles.Administrator : Roles.Customer);
        var session = await host.LoginAsync(email, portal);
        using var client = ClientWithToken(session.AccessToken);

        var response = await client.GetAsync("/api/v1/me", Ct);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task Anonymous_callers_get_401_not_403_on_every_protected_family()
    {
        host.SkipIfUnavailable();
        using var client = host.CreateClient();

        foreach (var path in new[] { "/api/v1/me", "/api/v1/me/orders", "/api/v1/cart", "/api/v1/my/shops", "/api/v1/admin/overview" })
        {
            Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(path, Ct)).StatusCode);
        }
    }

    [Fact]
    public async Task Shop_membership_is_still_authoritative_inside_the_seller_portal()
    {
        host.SkipIfUnavailable();
        var email = await host.CreateUserWithRolesAsync(Roles.Customer);
        var session = await host.LoginAsync(email, Portal.Seller);
        using var client = ClientWithToken(session.AccessToken);

        var response = await client.GetAsync($"/api/v1/my/shops/{Guid.NewGuid()}", Ct);

        // The portal check passed (not a portal error); the shop access check still refuses a non-member.
        Assert.Contains(response.StatusCode, new[] { HttpStatusCode.NotFound, HttpStatusCode.Forbidden });
        Assert.NotEqual("auth.portal_forbidden", await CodeOf(response));
    }

    [Fact]
    public async Task Openapi_is_not_served_outside_development()
    {
        host.SkipIfUnavailable();
        using var client = host.CreateClient();

        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/openapi/v1.json", Ct)).StatusCode);
    }

    [Fact]
    public async Task A_preflight_request_still_reaches_the_cors_middleware_before_authorization()
    {
        host.SkipIfUnavailable();
        await using var factory = host.Factory!.WithWebHostBuilder(b => b.UseSetting("Cors:AllowedOrigins:0", "https://app.example.test"));
        using var client = factory.CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Options, "/api/v1/me/orders");
        request.Headers.Add("Origin", "https://app.example.test");
        request.Headers.Add("Access-Control-Request-Method", "GET");
        request.Headers.Add("Access-Control-Request-Headers", "authorization");

        var response = await client.SendAsync(request, Ct);

        Assert.True(response.IsSuccessStatusCode, $"Preflight answered {(int)response.StatusCode}");
        Assert.True(response.Headers.Contains("Access-Control-Allow-Origin"));
    }
}
