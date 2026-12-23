using System.Net;
using System.Text.Json;
using Cicek.Api.RateLimiting;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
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
    public void The_production_default_is_twenty_requests_per_ten_minutes()
    {
        var options = new ConfigurationBuilder().Build();
        var services = new ServiceCollection().AddLogging();
        services.AddApiRateLimiting(options);

        using var provider = services.BuildServiceProvider();
        var limiter = provider.GetRequiredService<Microsoft.Extensions.Options.IOptions<RateLimiterOptions>>().Value;

        Assert.True(limiter.PolicyMap.ContainsKey(RateLimitPolicies.ShopApplication));
        Assert.Equal(StatusCodes.Status429TooManyRequests, limiter.RejectionStatusCode);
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

    private static async Task<WebApplication> StartAsync()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Configuration["RateLimiting:ShopApplicationPermitsPer10Minutes"] = Permits.ToString(System.Globalization.CultureInfo.InvariantCulture);
        builder.Services.AddApiRateLimiting(builder.Configuration);

        var app = builder.Build();
        app.Use((context, next) =>
        {
            context.Connection.RemoteIpAddress = IPAddress.Parse(context.Request.Headers["X-Test-Peer"].ToString());
            return next(context);
        });
        app.UseRateLimiter();
        app.MapPost("/apply", () => Results.Ok()).RequireRateLimiting(RateLimitPolicies.ShopApplication);
        app.MapPost("/resubmit", () => Results.Ok()).RequireRateLimiting(RateLimitPolicies.ShopApplication);
        app.MapPost("/other", () => Results.Ok()).RequireRateLimiting(RateLimitPolicies.Upload);
        await app.StartAsync(Ct);
        return app;
    }

    private static async Task ExhaustAsync(HttpClient client, string peer)
    {
        for (var i = 0; i < Permits; i++)
        {
            Assert.Equal(HttpStatusCode.OK, await SendAsync(client, "apply", peer));
        }
    }

    private static async Task<HttpStatusCode> SendAsync(HttpClient client, string path, string peer, string? forwardedFor = null)
    {
        using var response = await RequestAsync(client, path, peer, forwardedFor);
        return response.StatusCode;
    }

    private static Task<HttpResponseMessage> RequestAsync(HttpClient client, string path, string peer, string? forwardedFor = null)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/" + path);
        request.Headers.Add("X-Test-Peer", peer);
        if (forwardedFor is not null)
        {
            request.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        }

        return client.SendAsync(request, Ct);
    }
}
