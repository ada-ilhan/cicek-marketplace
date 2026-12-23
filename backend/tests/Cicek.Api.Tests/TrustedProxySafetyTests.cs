using Cicek.Api.Configuration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace Cicek.Api.Tests;

/// <summary>
/// Outside development and test the API refuses to start unless the trusted proxy (the BFF) is declared: without it every user
/// behind the BFF would be counted as the BFF's own address. The declaration is checked as written by the operator, never
/// widened, and a blank or unusable entry is refused with a message that names the key.
/// </summary>
public sealed class TrustedProxySafetyTests
{
    private static void Start(string environment, params (string Key, string Value)[] settings)
    {
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment(environment);
            builder.UseSetting("Auth:Jwt:SigningKey", new string('k', 40));
            builder.UseSetting("Database:Password", "x");
            foreach (var (key, value) in settings)
            {
                builder.UseSetting(key, value);
            }
        });

        _ = factory.Server; // ValidateOnStart runs before any request is served
    }

    [Fact]
    public void Production_without_a_declared_trusted_proxy_does_not_start()
    {
        var error = Assert.ThrowsAny<Exception>(() => Start("Production"));

        Assert.Contains("ReverseProxy:KnownProxies or ReverseProxy:KnownNetworks", error.ToString(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("ReverseProxy:KnownNetworks:0", "10.20.0.0/24")]
    [InlineData("ReverseProxy:KnownNetworks:0", "10.20.0.0/16")]
    [InlineData("ReverseProxy:KnownNetworks:0", "fd00:1:2::/48")]
    [InlineData("ReverseProxy:KnownProxies:0", "10.20.0.5")]
    public void Production_with_a_declared_trusted_proxy_starts(string key, string value) =>
        Start("Production", (key, value));

    [Theory]
    [InlineData("Development")]
    [InlineData("Testing")]
    public void Development_and_test_do_not_require_a_declaration(string environment) => Start(environment);

    [Theory]
    [InlineData("ReverseProxy:KnownNetworks:0", "")]
    [InlineData("ReverseProxy:KnownNetworks:0", "0.0.0.0/0")]
    [InlineData("ReverseProxy:KnownNetworks:0", "::/0")]
    [InlineData("ReverseProxy:KnownNetworks:0", "0.0.0.0/1")]
    [InlineData("ReverseProxy:KnownNetworks:0", "10.0.0.0/8")]
    [InlineData("ReverseProxy:KnownNetworks:0", "::/1")]
    [InlineData("ReverseProxy:KnownNetworks:0", "fd00::/32")]
    [InlineData("ReverseProxy:KnownNetworks:0", "::ffff:0.0.0.0/96")]
    [InlineData("ReverseProxy:KnownNetworks:0", "not-a-network")]
    [InlineData("ReverseProxy:KnownProxies:0", "0.0.0.0")]
    [InlineData("ReverseProxy:KnownProxies:0", "::")]
    [InlineData("ReverseProxy:KnownProxies:0", "")]
    [InlineData("ReverseProxy:KnownProxies:0", "not-an-address")]
    public void A_blank_or_unusable_entry_stops_the_application_in_every_environment(string key, string value)
    {
        Assert.ThrowsAny<Exception>(() => Start("Testing", (key, value)));
        Assert.ThrowsAny<Exception>(() => Start("Production", (key, value)));
    }

    [Fact]
    public void The_validator_counts_only_what_the_operator_declared_not_the_framework_loopback_default()
    {
        var environment = new FakeEnvironment("Production");
        var validator = new TrustedProxySafetyValidator(environment, TrustedPeers.None);

        var result = validator.Validate(null, new Microsoft.AspNetCore.Builder.ForwardedHeadersOptions()); // the defaults already contain loopback

        Assert.True(result.Failed);
    }

    private sealed class FakeEnvironment(string name) : Microsoft.Extensions.Hosting.IHostEnvironment
    {
        public string EnvironmentName { get; set; } = name;

        public string ApplicationName { get; set; } = "test";

        public string ContentRootPath { get; set; } = ".";

        public Microsoft.Extensions.FileProviders.IFileProvider ContentRootFileProvider { get; set; } = new Microsoft.Extensions.FileProviders.NullFileProvider();
    }
}
