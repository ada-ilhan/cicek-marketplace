using Cicek.Api.Auth;
using Cicek.Application.Abstractions.Identity;
using Cicek.Domain.Identity;
using Microsoft.Extensions.Options;

namespace Cicek.Api.Tests;

/// <summary>The administrator access-token cap is a cap: it never lengthens a shorter configured lifetime.</summary>
public sealed class AccessTokenLifetimeTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 24, 12, 0, 0, TimeSpan.Zero);

    private static AccessToken Issue(TimeSpan configured, Portal portal) =>
        new JwtAccessTokenIssuer(
            Options.Create(new JwtOptions { Issuer = "cicek-api", SigningKey = new string('k', 40), AccessTokenLifetime = configured }),
            new FixedTime(Now))
            .Issue(new UserAccount(Guid.NewGuid(), "a@example.com", ["Administrator"], false), portal);

    [Theory]
    [InlineData(60, 5)]
    [InlineData(10, 5)]
    [InlineData(5, 5)]
    [InlineData(2, 2)]
    [InlineData(1, 1)]
    public void Administrator_tokens_use_the_smaller_of_the_configured_lifetime_and_five_minutes(int configuredMinutes, int expectedMinutes)
    {
        Assert.Equal(Now.AddMinutes(expectedMinutes), Issue(TimeSpan.FromMinutes(configuredMinutes), Portal.Admin).ExpiresAt);
    }

    [Theory]
    [InlineData(Portal.Customer)]
    [InlineData(Portal.Seller)]
    public void Customer_and_seller_tokens_keep_the_configured_lifetime(Portal portal)
    {
        Assert.Equal(Now.AddMinutes(60), Issue(TimeSpan.FromMinutes(60), portal).ExpiresAt);
        Assert.Equal(Now.AddMinutes(2), Issue(TimeSpan.FromMinutes(2), portal).ExpiresAt);
    }

    private sealed class FixedTime(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }
}
