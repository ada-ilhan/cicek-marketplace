using System.Net;
using System.Security.Claims;
using System.Text.Json;
using Cicek.Api.Auth;
using Cicek.Api.Configuration;
using Cicek.Api.RateLimiting;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;

namespace Cicek.Api.Tests;

/// <summary>
/// The shared per-client-IP limit for shop applications and resubmissions (initial value: 20 requests per 10 minutes).
/// The limiter is exercised through a minimal host that uses the production policy registration; trusted-proxy address
/// resolution is covered by <see cref="RateLimitingTests"/> and shares the same client key.
/// </summary>
public sealed class ShopApplicationRateLimitTests
{
    private const int Permits = 3;

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task The_production_default_is_twenty_requests_per_ten_minutes()
    {
        await using var app = await StartAsync(permits: null);
        using var client = app.GetTestClient();

        for (var i = 0; i < 20; i++)
        {
            Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "apply", "198.51.100.77"));
        }

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "apply", "198.51.100.77"));
    }
    [Fact]
    public async Task Applications_and_resubmissions_share_one_counter_per_client_address()
    {
        await using var app = await StartAsync();
        using var client = app.GetTestClient();

        Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "apply", "198.51.100.1"));
        Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "resubmit", "198.51.100.1"));
        Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "apply", "198.51.100.1"));

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "resubmit", "198.51.100.1"));
        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "apply", "198.51.100.1"));
    }

    [Fact]
    public async Task Rejected_requests_carry_a_rate_limited_problem_and_a_Retry_After_header()
    {
        await using var app = await StartAsync();
        using var client = app.GetTestClient();
        await ExhaustAsync(client, "198.51.100.2");

        using var response = await RequestAsync(client, "apply", "198.51.100.2");
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(Ct));

        Assert.Equal(HttpStatusCode.TooManyRequests, response.StatusCode);
        Assert.Equal("rate_limited", json.RootElement.GetProperty("code").GetString());
        Assert.True(response.Headers.TryGetValues("Retry-After", out var values));
        Assert.InRange(int.Parse(Assert.Single(values), System.Globalization.CultureInfo.InvariantCulture), 1, 600);
    }

    [Fact]
    public async Task Different_client_addresses_are_counted_independently()
    {
        await using var app = await StartAsync();
        using var client = app.GetTestClient();
        await ExhaustAsync(client, "198.51.100.3");

        Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "apply", "198.51.100.4"));
        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "apply", "198.51.100.3"));
    }

    [Fact]
    public async Task A_forwarding_header_does_not_choose_the_counted_identity()
    {
        await using var app = await StartAsync();
        using var client = app.GetTestClient();

        for (var i = 1; i <= Permits; i++)
        {
            await SendAsync(client, "apply", "203.0.113.9", forwardedFor: $"192.0.2.{i}");
        }

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "apply", "203.0.113.9", forwardedFor: "192.0.2.200"));
    }

    [Fact]
    public async Task Exhausting_the_application_limit_does_not_consume_the_other_endpoint_limits()
    {
        await using var app = await StartAsync();
        using var client = app.GetTestClient();
        await ExhaustAsync(client, "198.51.100.5");

        Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "other", "198.51.100.5"));
    }

    [Fact]
    public async Task The_real_apply_and_resubmit_endpoints_use_the_shared_policy_and_no_other_endpoint_does()
    {
        await using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Testing");
            builder.UseSetting("Auth:Jwt:SigningKey", new string('k', 40));
            builder.UseSetting("Database:DataSource", "127.0.0.1:1/unreachable");
            builder.UseSetting("Database:Password", "not-used");
            builder.UseSetting("Database:ConnectionTimeoutSeconds", "1");
        });
        _ = factory.Server; // build the host

        var endpoints = factory.Services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>();
        var limited = endpoints
            .Where(e => e.Metadata.GetMetadata<EnableRateLimitingAttribute>()?.PolicyName == RateLimitPolicies.ShopApplication)
            .Select(e => $"{e.Metadata.GetMetadata<HttpMethodMetadata>()?.HttpMethods.Single()} {e.RoutePattern.RawText}")
            .Order(StringComparer.Ordinal)
            .ToArray();

        Assert.Equal(["POST /api/v1/my/shops/{shopId:guid}/resubmit", "POST /api/v1/shops"], limited);
    }

    private static async Task<WebApplication> StartAsync(int? permits = Permits, string? trustedNetwork = null, TimeSpan? window = null)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Testing" });
        builder.WebHost.UseTestServer();
        if (permits is not null)
        {
            builder.Configuration["RateLimiting:ShopApplicationPermitsPer10Minutes"] = permits.Value.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }

        if (trustedNetwork is not null)
        {
            builder.Configuration["ReverseProxy:KnownNetworks:0"] = trustedNetwork;
        }

        builder.Services.AddApiRateLimiting(builder.Configuration);
        builder.Services.AddTrustedProxies(builder.Configuration); // the production forwarded-headers and trusted-peer setup
        if (window is not null)
        {
            var configured = permits ?? 20;
            builder.Services.AddSingleton(new RateLimitPolicies.ShopApplicationLimit(configured, window.Value));
        }

        var app = builder.Build();
        app.Use((context, next) =>
        {
            context.Connection.RemoteIpAddress = IPAddress.Parse(context.Request.Headers["X-Test-Peer"].ToString());
            return next(context);
        });
        app.UseForwardedHeaders();
        app.Use((context, next) =>
        {
            if (context.Request.Headers.TryGetValue("X-Test-User", out var user))
            {
                context.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(AuthConstants.SubjectClaim, user.ToString())], "test"));
            }

            return next(context);
        });
        app.UseRateLimiter();
        app.MapPost("/apply", () => Results.Ok()).RequireRateLimiting(RateLimitPolicies.ShopApplication);
        app.MapPost("/resubmit", () => Results.Ok()).RequireRateLimiting(RateLimitPolicies.ShopApplication);
        app.MapPost("/other", () => Results.Ok()).RequireRateLimiting(RateLimitPolicies.Upload);
        await app.StartAsync(Ct);
        return app;
    }

    private static async Task ExhaustAsync(HttpClient client, string peer, string? user = null, string? forwardedFor = null)
    {
        for (var i = 0; i < Permits; i++)
        {
            Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "apply", peer, forwardedFor, user));
        }
    }

    private static async Task<HttpStatusCode> SendAsync(HttpClient client, string path, string peer, string? forwardedFor = null, string? user = null)
    {
        using var response = await RequestAsync(client, path, peer, forwardedFor, user);
        return response.StatusCode;
    }

    private static Task<HttpResponseMessage> RequestAsync(HttpClient client, string path, string peer, string? forwardedFor = null, string? user = null)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/" + path);
        request.Headers.Add("X-Test-Peer", peer);
        if (forwardedFor is not null)
        {
            request.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        }

        if (user is not null)
        {
            request.Headers.Add("X-Test-User", user);
        }

        return client.SendAsync(request, Ct);
    }

    // ---- the trusted BFF and the shared-address problem ---------------------------------------------------------------

    private const string Bff = "10.20.0.5";
    private const string BffNetwork = "10.20.0.0/24";
    private static readonly string UserA = Guid.NewGuid().ToString();
    private static readonly string UserB = Guid.NewGuid().ToString();

    [Fact]
    public async Task Applicants_behind_a_BFF_that_does_not_forward_the_client_address_do_not_share_one_quota()
    {
        await using var app = await StartAsync(trustedNetwork: BffNetwork);
        using var client = app.GetTestClient();
        await ExhaustAsync(client, Bff, UserA); // no X-Forwarded-For: the peer is the BFF itself

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "apply", Bff, user: UserA));
        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "resubmit", Bff, user: UserA)); // still one counter per account
        Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "apply", Bff, user: UserB)); // an unrelated applicant is not affected
    }

    [Fact]
    public async Task A_request_that_cannot_be_attributed_shares_one_bounded_bucket_and_never_runs_unlimited()
    {
        await using var app = await StartAsync(trustedNetwork: BffNetwork);
        using var client = app.GetTestClient();

        await ExhaustAsync(client, Bff); // trusted peer, no forwarded address, no authenticated account

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "apply", Bff));
    }

    [Fact]
    public async Task A_forwarded_client_address_from_the_trusted_BFF_is_the_partition_and_the_account_does_not_matter()
    {
        await using var app = await StartAsync(trustedNetwork: BffNetwork);
        using var client = app.GetTestClient();
        await ExhaustAsync(client, Bff, UserA, forwardedFor: "198.51.100.1");

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "apply", Bff, "198.51.100.1", UserB)); // same client address, another account
        Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "apply", Bff, "198.51.100.2", UserA)); // another client address
    }

    [Fact]
    public async Task A_caller_cannot_choose_the_partition_with_a_forwarding_header_or_an_account_header_alone()
    {
        await using var app = await StartAsync(trustedNetwork: BffNetwork);
        using var client = app.GetTestClient();

        for (var i = 1; i <= Permits; i++)
        {
            await SendAsync(client, "apply", "203.0.113.9", forwardedFor: $"192.0.2.{i}", user: UserA); // an untrusted peer
        }

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "apply", "203.0.113.9", "192.0.2.200", UserB));
    }

    [Fact]
    public async Task The_quota_is_available_again_after_the_window()
    {
        await using var app = await StartAsync(window: TimeSpan.FromSeconds(2));
        using var client = app.GetTestClient();
        await ExhaustAsync(client, "198.51.100.30");
        using var refused = await RequestAsync(client, "apply", "198.51.100.30");
        Assert.Equal(HttpStatusCode.TooManyRequests, refused.StatusCode);
        Assert.True(refused.Headers.Contains("Retry-After"));

        var recovered = false;
        var deadline = DateTime.UtcNow.AddSeconds(15); // the bound only turns a hang into a failure
        while (!recovered && DateTime.UtcNow < deadline)
        {
            recovered = await SendAsync(client, "apply", "198.51.100.30") == HttpStatusCode.OK;
            if (!recovered)
            {
                await Task.Delay(100, Ct);
            }
        }

        Assert.True(recovered, "the quota did not replenish after the window");
        Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "resubmit", "198.51.100.30")); // and it is the shared counter again
    }

    [Fact]
    public void Trusted_peers_are_matched_by_address_and_network_with_the_mapped_form_normalised()
    {
        var peers = new TrustedPeers([IPAddress.Parse("192.0.2.7")], [System.Net.IPNetwork.Parse("10.20.0.0/24")]);

        Assert.True(peers.Contains(IPAddress.Parse("192.0.2.7")));
        Assert.True(peers.Contains(IPAddress.Parse("::ffff:192.0.2.7")));
        Assert.True(peers.Contains(IPAddress.Parse("10.20.0.99")));
        Assert.False(peers.Contains(IPAddress.Parse("10.20.1.1")));
        Assert.False(peers.Contains(IPAddress.Loopback)); // the framework's loopback default is not an operator declaration
        Assert.False(peers.Contains(null));
        Assert.False(TrustedPeers.None.Contains(IPAddress.Parse("10.20.0.5")));
    }
}
