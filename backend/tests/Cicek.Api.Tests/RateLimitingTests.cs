using System.Net;
using System.Net.Http.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;

namespace Cicek.Api.Tests;

/// <summary>
/// Which client a request is counted against. The real middleware pipeline is used; requests are rejected by the
/// limiter or by validation, so no database is needed (the configured data source is deliberately unreachable).
/// </summary>
public sealed class RateLimitingTests
{
    private const string TrustedBff = "10.20.0.5";
    private const string TrustedNetwork = "10.20.0.0/24";
    private const int Limit = 3;

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task Clients_behind_the_trusted_BFF_have_independent_quotas()
    {
        await using var factory = Host();
        using var client = factory.CreateClient();

        await ExhaustAsync(client, TrustedBff, "198.51.100.1");

        Assert.NotEqual(HttpStatusCode.TooManyRequests, await SendAsync(client, TrustedBff, "198.51.100.2"));
    }

    [Fact]
    public async Task An_untrusted_peer_cannot_choose_the_identity_it_is_counted_as()
    {
        await using var factory = Host();
        using var client = factory.CreateClient();

        for (var i = 1; i <= Limit; i++)
        {
            await SendAsync(client, "203.0.113.9", $"198.51.100.{i}");
        }

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "203.0.113.9", "198.51.100.200"));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("not-an-address")]
    public async Task Missing_or_unreadable_forwarding_information_counts_against_the_BFF_itself(string? forwardedFor)
    {
        await using var factory = Host();
        using var client = factory.CreateClient();

        await ExhaustAsync(client, TrustedBff, forwardedFor);

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, TrustedBff, forwardedFor));
    }

    [Fact]
    public async Task Only_the_entry_added_by_the_trusted_BFF_is_used()
    {
        await using var factory = Host();
        using var client = factory.CreateClient();

        for (var i = 1; i <= Limit; i++)
        {
            await SendAsync(client, TrustedBff, $"192.0.2.{i}, 198.51.100.7");
        }

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, TrustedBff, "192.0.2.99, 198.51.100.7"));
    }

    [Fact]
    public async Task An_IPv4_address_and_its_IPv6_mapped_form_are_the_same_client()
    {
        await using var factory = Host();
        using var client = factory.CreateClient();

        await ExhaustAsync(client, "198.51.100.9", null);

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, "::ffff:198.51.100.9", null));
    }

    [Fact]
    public async Task IPv6_clients_are_counted_by_their_64_bit_prefix()
    {
        await using var factory = Host();
        using var client = factory.CreateClient();

        await ExhaustAsync(client, TrustedBff, "2001:db8:1:2::10");

        Assert.Equal(HttpStatusCode.TooManyRequests, await SendAsync(client, TrustedBff, "2001:db8:1:2:ffff::20"));
        Assert.NotEqual(HttpStatusCode.TooManyRequests, await SendAsync(client, TrustedBff, "2001:db8:1:3::10"));
    }

    [Theory]
    [InlineData("0.0.0.0/0")]
    [InlineData("::/0")]
    [InlineData("not-a-network")]
    public async Task A_trust_everything_or_unreadable_network_stops_the_application(string network)
    {
        await using var factory = Host(network);

        Assert.ThrowsAny<Exception>(() => factory.CreateClient());
    }

    private static WebApplicationFactory<Program> Host(string trustedNetwork = TrustedNetwork) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Testing");
            builder.UseSetting("Auth:Jwt:SigningKey", new string('k', 40));
            builder.UseSetting("Database:DataSource", "127.0.0.1:1/unreachable");
            builder.UseSetting("Database:Password", "not-used");
            builder.UseSetting("Database:ConnectionTimeoutSeconds", "1");
            builder.UseSetting("RateLimiting:AuthPermitsPerMinute", Limit.ToString(System.Globalization.CultureInfo.InvariantCulture));
            builder.UseSetting("ReverseProxy:KnownNetworks:0", trustedNetwork);
            builder.ConfigureTestServices(services => services.AddSingleton<IStartupFilter, PeerAddressFilter>());
        });

    private static async Task ExhaustAsync(HttpClient client, string peer, string? forwardedFor)
    {
        for (var i = 0; i < Limit; i++)
        {
            Assert.NotEqual(HttpStatusCode.TooManyRequests, await SendAsync(client, peer, forwardedFor));
        }
    }

    private static async Task<HttpStatusCode> SendAsync(HttpClient client, string peer, string? forwardedFor)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/v1/auth/login") { Content = JsonContent.Create(new { }) };
        request.Headers.Add(PeerAddressFilter.Header, peer);
        if (forwardedFor is not null)
        {
            request.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        }

        using var response = await client.SendAsync(request, Ct);
        return response.StatusCode;
    }

    /// <summary>The in-memory test server has no network peer; this gives each request one.</summary>
    private sealed class PeerAddressFilter : IStartupFilter
    {
        public const string Header = "X-Test-Peer";

        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use((context, nextMiddleware) =>
            {
                context.Connection.RemoteIpAddress = IPAddress.Parse(context.Request.Headers[Header].ToString());
                return nextMiddleware(context);
            });
            next(app);
        };
    }
}
