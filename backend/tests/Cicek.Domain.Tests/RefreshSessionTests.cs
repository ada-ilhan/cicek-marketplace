using Cicek.Domain.Identity;
using Cicek.SharedKernel.Domain;

namespace Cicek.Domain.Tests;

public sealed class RefreshSessionTests
{
    private static readonly DateTimeOffset Now = new(2026, 10, 13, 12, 0, 0, TimeSpan.Zero);
    private static readonly TimeSpan TokenLifetime = TimeSpan.FromDays(14);
    private static readonly TimeSpan FamilyLifetime = TimeSpan.FromDays(30);

    private static string Hash(char c) => new(c, RefreshSession.TokenHashLength);

    private static RefreshSession NewSession() =>
        RefreshSession.StartFamily(Guid.NewGuid(), Portal.Customer, Hash('a'), Now, TokenLifetime, FamilyLifetime);

    [Fact]
    public void New_session_is_active_until_it_expires()
    {
        var session = NewSession();

        Assert.Equal(RefreshSessionState.Active, session.GetState(Now));
        Assert.Equal(RefreshSessionState.Active, session.GetState(Now + TokenLifetime - TimeSpan.FromSeconds(1)));
        Assert.Equal(RefreshSessionState.Expired, session.GetState(Now + TokenLifetime));
    }

    [Fact]
    public void Rotation_consumes_the_token_and_keeps_the_family()
    {
        var session = NewSession();

        var successor = session.Rotate(Hash('b'), Now.AddHours(1), TokenLifetime);

        Assert.Equal(RefreshSessionState.AlreadyRotated, session.GetState(Now.AddHours(1)));
        Assert.Equal(successor.Id, session.ReplacedBySessionId);
        Assert.Equal(session.FamilyId, successor.FamilyId);
        Assert.Equal(session.UserId, successor.UserId);
        Assert.Equal(RefreshSessionState.Active, successor.GetState(Now.AddHours(1)));
    }

    [Fact]
    public void Rotated_token_cannot_be_rotated_again()
    {
        var session = NewSession();
        session.Rotate(Hash('b'), Now, TokenLifetime);

        var ex = Assert.Throws<DomainException>(() => session.Rotate(Hash('c'), Now, TokenLifetime));
        Assert.Equal("identity.refresh.not_active", ex.Code);
    }

    [Fact]
    public void Successor_never_outlives_the_family()
    {
        var session = NewSession();
        var second = session.Rotate(Hash('b'), Now + TimeSpan.FromDays(10), TokenLifetime);

        // Day 20 + 14 days would be day 34; the family ends on day 30.
        var third = second.Rotate(Hash('c'), Now + TimeSpan.FromDays(20), TokenLifetime);

        Assert.Equal(Now + TimeSpan.FromDays(24), second.ExpiresAt);
        Assert.Equal(Now + FamilyLifetime, third.ExpiresAt);
    }

    [Fact]
    public void Revocation_is_idempotent_and_keeps_the_first_reason()
    {
        var session = NewSession();

        session.Revoke(RefreshSessionRevocationReason.LoggedOut, Now);
        session.Revoke(RefreshSessionRevocationReason.ReuseDetected, Now.AddMinutes(1));

        Assert.Equal(RefreshSessionRevocationReason.LoggedOut, session.RevocationReason);
        Assert.Equal(Now, session.RevokedAt);
        Assert.Equal(RefreshSessionState.Revoked, session.GetState(Now));
    }

    [Fact]
    public void Revoke_cannot_be_used_to_mark_rotation()
    {
        Assert.Throws<DomainException>(() => NewSession().Revoke(RefreshSessionRevocationReason.Rotated, Now));
    }

    [Theory]
    [InlineData("")]
    [InlineData("short")]
    public void Invalid_hash_is_rejected(string hash)
    {
        Assert.Throws<DomainException>(() => RefreshSession.StartFamily(Guid.NewGuid(), Portal.Customer, hash, Now, TokenLifetime, FamilyLifetime));
    }

    [Fact]
    public void Token_lifetime_may_not_exceed_family_lifetime()
    {
        Assert.Throws<DomainException>(() =>
            RefreshSession.StartFamily(Guid.NewGuid(), Portal.Customer, Hash('a'), Now, TimeSpan.FromDays(40), FamilyLifetime));
    }

    [Theory]
    [InlineData(Portal.Customer)]
    [InlineData(Portal.Seller)]
    [InlineData(Portal.Admin)]
    public void A_family_starts_bound_to_its_portal_and_rotation_copies_it(Portal portal)
    {
        var session = RefreshSession.StartFamily(Guid.NewGuid(), portal, Hash('a'), Now, TokenLifetime, FamilyLifetime);

        var successor = session.Rotate(Hash('b'), Now, TokenLifetime);

        Assert.Equal(portal, session.Portal);
        Assert.Equal(portal, successor.Portal);
        Assert.True(session.IsFor(portal));
        Assert.All(Enum.GetValues<Portal>().Where(p => p != portal), other => Assert.False(session.IsFor(other)));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(4)]
    [InlineData(-1)]
    public void A_family_cannot_start_without_a_valid_portal(int undefined)
    {
        var ex = Assert.Throws<DomainException>(() =>
            RefreshSession.StartFamily(Guid.NewGuid(), (Portal)undefined, Hash('a'), Now, TokenLifetime, FamilyLifetime));

        Assert.Equal("identity.refresh.portal_required", ex.Code);
    }

    [Fact]
    public void A_legacy_session_without_a_portal_matches_no_portal_and_cannot_be_rotated()
    {
        var session = NewSession();
        typeof(RefreshSession).GetProperty(nameof(RefreshSession.Portal))!.SetValue(session, null); // a row from before portal binding

        Assert.All(Enum.GetValues<Portal>(), portal => Assert.False(session.IsFor(portal)));
        var ex = Assert.Throws<DomainException>(() => session.Rotate(Hash('b'), Now, TokenLifetime));
        Assert.Equal("identity.refresh.portal_required", ex.Code);
        Assert.Null(session.ReplacedBySessionId);
    }

    [Fact]
    public void A_legacy_session_can_still_be_revoked()
    {
        var session = NewSession();
        typeof(RefreshSession).GetProperty(nameof(RefreshSession.Portal))!.SetValue(session, null);

        session.Revoke(RefreshSessionRevocationReason.LoggedOut, Now);

        Assert.Equal(RefreshSessionState.Revoked, session.GetState(Now));
    }
}
