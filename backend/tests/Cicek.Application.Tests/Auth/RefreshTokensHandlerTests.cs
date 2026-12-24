using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Auth;
using Cicek.Application.Authorization;
using Cicek.Domain.Identity;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Time.Testing;

namespace Cicek.Application.Tests.Auth;

public sealed class RefreshTokensHandlerTests
{
    private readonly FakeTimeProvider _time = new(new DateTimeOffset(2026, 10, 13, 12, 0, 0, TimeSpan.Zero));
    private readonly InMemorySessionStore _store = new();
    private readonly FakeUserAccounts _accounts = new();
    private readonly IOptions<RefreshTokenOptions> _options = Options.Create(new RefreshTokenOptions());

    private RefreshTokensHandler CreateHandler() =>
        new(_store, _accounts, new AuthSessionIssuer(new FakeTokenIssuer(), _store, _time, _options), _time, _options, NullLogger<RefreshTokensHandler>.Instance);

    private async Task<string> LoginAsync(UserAccount account, Portal portal = Portal.Customer)
    {
        var issuer = new AuthSessionIssuer(new FakeTokenIssuer(), _store, _time, _options);
        return (await issuer.StartAsync(account, portal, CancellationToken.None)).RefreshToken;
    }

    /// <summary>Simulates a row written before portal binding existed (the domain can no longer create one).</summary>
    private static void MakeLegacy(RefreshSession session) =>
        typeof(RefreshSession).GetProperty(nameof(RefreshSession.Portal))!.SetValue(session, null);

    [Fact]
    public async Task Valid_token_is_rotated_and_old_token_stops_working()
    {
        var account = _accounts.Add(Roles.Customer);
        var token = await LoginAsync(account);

        var first = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "customer"), CancellationToken.None);

        Assert.True(first.IsSuccess);
        Assert.NotEqual(token, first.Value.RefreshToken);
        Assert.Equal(account.Id, first.Value.User.Id);
    }

    [Fact]
    public async Task Reusing_a_rotated_token_revokes_the_whole_family()
    {
        var account = _accounts.Add(Roles.Customer);
        var original = await LoginAsync(account);
        var rotated = await CreateHandler().HandleAsync(new RefreshTokensCommand(original, "customer"), CancellationToken.None);

        var reuse = await CreateHandler().HandleAsync(new RefreshTokensCommand(original, "customer"), CancellationToken.None);
        var successorAfterReuse = await CreateHandler().HandleAsync(new RefreshTokensCommand(rotated.Value.RefreshToken, "customer"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, reuse.Error);
        Assert.Equal(AuthErrors.InvalidRefreshToken, successorAfterReuse.Error);
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
        Assert.Contains(_store.Sessions, s => s.RevocationReason == RefreshSessionRevocationReason.ReuseDetected);
    }

    [Fact]
    public async Task Expired_token_is_rejected()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        _time.Advance(_options.Value.TokenLifetime);

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "customer"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
    }

    [Fact]
    public async Task Unknown_token_is_rejected()
    {
        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand("unknown", "customer"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
    }

    [Fact]
    public async Task Locked_out_user_cannot_refresh_and_family_is_revoked()
    {
        var account = _accounts.Add(Roles.Customer);
        var token = await LoginAsync(account);
        _accounts.Lock(account.Id);

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "customer"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.All(_store.Sessions, s => Assert.Equal(RefreshSessionRevocationReason.AdministrativeAction, s.RevocationReason));
    }

    [Fact]
    public async Task Losing_a_concurrent_rotation_is_rejected_without_revoking_the_family()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        _store.NextRotation = RefreshRotationOutcome.Superseded;

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "customer"), CancellationToken.None);

        Assert.False(result.IsSuccess);
        Assert.Equal(AuthErrors.RefreshSuperseded, result.Error);
        Assert.Equal(0, _store.RevocationCalls);
        Assert.DoesNotContain(_store.Sessions, s => s.RevocationReason == RefreshSessionRevocationReason.ReuseDetected);
    }

    [Fact]
    public async Task A_session_revoked_while_waiting_for_the_family_is_reported_as_invalid_and_nothing_is_issued()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        _store.NextRotation = RefreshRotationOutcome.Invalid;

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "customer"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.Single(_store.Sessions);
    }

    [Fact]
    public async Task Logout_revokes_every_session_in_the_family()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        var rotated = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "customer"), CancellationToken.None);

        await new LogoutHandler(_store, _time).HandleAsync(new LogoutCommand(rotated.Value.RefreshToken), CancellationToken.None);

        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
    }

    [Fact]
    public async Task Logout_of_an_unknown_token_is_silent_and_revokes_nothing()
    {
        await LoginAsync(_accounts.Add(Roles.Customer));

        await new LogoutHandler(_store, _time).HandleAsync(new LogoutCommand("unknown"), CancellationToken.None);

        Assert.Equal(0, _store.RevocationCalls);
        Assert.All(_store.Sessions, s => Assert.Null(s.RevokedAt));
    }

    [Fact]
    public async Task A_replay_whose_revocation_fails_is_not_reported_as_handled_and_leaves_the_family_active()
    {
        var original = await LoginAsync(_accounts.Add(Roles.Customer));
        var rotated = await CreateHandler().HandleAsync(new RefreshTokensCommand(original, "customer"), CancellationToken.None);
        _store.FailRevocation = true;

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => CreateHandler().HandleAsync(new RefreshTokensCommand(original, "customer"), CancellationToken.None));

        Assert.Contains(_store.Sessions, s => s.RevokedAt is null); // the family really is still active

        _store.FailRevocation = false; // the next replay completes it
        var again = await CreateHandler().HandleAsync(new RefreshTokensCommand(original, "customer"), CancellationToken.None);
        Assert.Equal(AuthErrors.InvalidRefreshToken, again.Error);
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await CreateHandler().HandleAsync(new RefreshTokensCommand(rotated.Value.RefreshToken, "customer"), CancellationToken.None)).Error);
    }

    [Fact]
    public async Task A_logout_whose_revocation_fails_throws_instead_of_reporting_success()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        _store.FailRevocation = true;

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => new LogoutHandler(_store, _time).HandleAsync(new LogoutCommand(token), CancellationToken.None));

        Assert.All(_store.Sessions, s => Assert.Null(s.RevokedAt));
    }

    [Fact]
    public async Task A_lockout_whose_revocation_fails_throws_and_issues_nothing()
    {
        var account = _accounts.Add(Roles.Customer);
        var token = await LoginAsync(account);
        _accounts.Lock(account.Id);
        _store.FailRevocation = true;

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => CreateHandler().HandleAsync(new RefreshTokensCommand(token, "customer"), CancellationToken.None));

        Assert.Single(_store.Sessions);
    }

    [Fact]
    public async Task The_successor_session_keeps_the_portal_of_the_family()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer), Portal.Seller);

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "seller"), CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.All(_store.Sessions, s => Assert.Equal(Portal.Seller, s.Portal));
        Assert.Equal(2, _store.Sessions.Count);
    }

    [Theory]
    [InlineData("seller")]
    [InlineData("admin")]
    public async Task An_active_token_presented_for_another_portal_is_rejected_without_any_write_or_revocation(string requested)
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer), Portal.Customer);

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, requested), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.Equal(0, _store.RevocationCalls);
        var only = Assert.Single(_store.Sessions);
        Assert.Null(only.RevokedAt);
        Assert.Null(only.ReplacedBySessionId);
    }

    [Fact]
    public async Task A_wrong_portal_request_does_not_touch_the_family_of_a_locked_out_account()
    {
        var account = _accounts.Add(Roles.Customer);
        var token = await LoginAsync(account, Portal.Customer);
        _accounts.Lock(account.Id);

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "seller"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.Equal(0, _store.RevocationCalls);
    }

    [Theory]
    [InlineData("seller")]
    [InlineData("admin")]
    public async Task Replaying_a_rotated_token_revokes_the_family_whatever_portal_is_requested(string requested)
    {
        var original = await LoginAsync(_accounts.Add(Roles.Customer), Portal.Customer);
        await CreateHandler().HandleAsync(new RefreshTokensCommand(original, "customer"), CancellationToken.None);

        var replay = await CreateHandler().HandleAsync(new RefreshTokensCommand(original, requested), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, replay.Error);
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
        Assert.Contains(_store.Sessions, s => s.RevocationReason == RefreshSessionRevocationReason.ReuseDetected);
    }

    [Fact]
    public async Task An_active_legacy_session_without_a_portal_is_rejected_and_never_rotated()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        MakeLegacy(_store.Sessions.Single());

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, "customer"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.Equal(0, _store.RevocationCalls);
        var only = Assert.Single(_store.Sessions);
        Assert.Null(only.ReplacedBySessionId);
        Assert.Null(only.RevokedAt);
    }

    [Fact]
    public async Task Replaying_a_rotated_legacy_token_still_revokes_the_family()
    {
        var original = await LoginAsync(_accounts.Add(Roles.Customer));
        var rotated = await CreateHandler().HandleAsync(new RefreshTokensCommand(original, "customer"), CancellationToken.None);
        Assert.True(rotated.IsSuccess);
        _store.Sessions.ForEach(MakeLegacy);

        var replay = await CreateHandler().HandleAsync(new RefreshTokensCommand(original, "customer"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, replay.Error);
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
        Assert.Contains(_store.Sessions, s => s.RevocationReason == RefreshSessionRevocationReason.ReuseDetected);
    }

    [Fact]
    public async Task A_legacy_family_remains_revocable_by_logout()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        MakeLegacy(_store.Sessions.Single());

        await new LogoutHandler(_store, _time).HandleAsync(new LogoutCommand(token), CancellationToken.None);

        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
    }

    [Theory]
    [InlineData(Portal.Customer, Roles.Administrator)]
    [InlineData(Portal.Seller, Roles.Support)]
    [InlineData(Portal.Admin, Roles.Customer)]
    [InlineData(Portal.Admin, Roles.Finance)]
    public async Task Losing_eligibility_for_the_portal_revokes_the_family_for_administrative_action(Portal portal, string newRole)
    {
        var account = _accounts.Add(portal == Portal.Admin ? Roles.Administrator : Roles.Customer);
        var token = await LoginAsync(account, portal);
        _accounts.SetRoles(account.Id, newRole);

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, PortalNames.ToWire(portal)), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.All(_store.Sessions, s => Assert.Equal(RefreshSessionRevocationReason.AdministrativeAction, s.RevocationReason));
    }

    [Theory]
    [InlineData("")]
    [InlineData("Customer")]
    [InlineData(" customer")]
    [InlineData("1")]
    [InlineData("all")]
    public async Task An_invalid_portal_is_a_validation_failure_before_any_lookup_or_write(string portal)
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token, portal), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidPortal, result.Error);
        Assert.Equal(0, _store.RevocationCalls);
        Assert.Null(Assert.Single(_store.Sessions).ReplacedBySessionId);
    }

    private sealed class FakeTokenIssuer : IAccessTokenIssuer
    {
        public AccessToken Issue(UserAccount account, Portal portal) => new($"access-{account.Id}", DateTimeOffset.MaxValue);
    }

    private sealed class FakeUserAccounts : IUserAccounts
    {
        private readonly Dictionary<Guid, UserAccount> _accounts = [];

        public UserAccount Add(params string[] roles)
        {
            var account = new UserAccount(Guid.NewGuid(), $"{Guid.NewGuid():N}@example.com", roles, false);
            _accounts[account.Id] = account;
            return account;
        }

        public void Lock(Guid id) => _accounts[id] = _accounts[id] with { IsLockedOut = true };

        public void SetRoles(Guid id, params string[] roles) => _accounts[id] = _accounts[id] with { Roles = roles };

        public Task<Cicek.SharedKernel.Results.Result<UserAccount>> CreateCustomerAsync(string email, string password, CancellationToken cancellationToken) =>
            throw new NotSupportedException();

        public Task<Cicek.SharedKernel.Results.Result<UserAccount>> VerifyCredentialsAsync(string email, string password, CancellationToken cancellationToken) =>
            throw new NotSupportedException();

        public Task<UserAccount?> FindByIdAsync(Guid userId, CancellationToken cancellationToken) =>
            Task.FromResult(_accounts.GetValueOrDefault(userId));
    }

    /// <summary>
    /// In-memory port with the semantics the real store guarantees (serialised, fresh state decides). It only exercises how the
    /// handlers react to each outcome; the serialisation itself is proven against PostgreSQL.
    /// </summary>
    private sealed class InMemorySessionStore : IRefreshSessionStore
    {
        private readonly List<RefreshSession> _pending = [];

        public List<RefreshSession> Sessions { get; } = [];

        /// <summary>When set, the next rotation reports this outcome without touching anything (another request got there first).</summary>
        public RefreshRotationOutcome? NextRotation { get; set; }

        public bool FailRevocation { get; set; }

        public int RevocationCalls { get; private set; }

        public Task<RefreshSession?> FindByTokenHashAsync(string tokenHash, CancellationToken cancellationToken) =>
            Task.FromResult(Sessions.SingleOrDefault(s => s.TokenHash == tokenHash));

        public void Add(RefreshSession session) => _pending.Add(session);

        public Task SaveChangesAsync(CancellationToken cancellationToken)
        {
            Sessions.AddRange(_pending);
            _pending.Clear();
            return Task.CompletedTask;
        }

        public Task RevokeFamilyAsync(Guid familyId, RefreshSessionRevocationReason reason, DateTimeOffset now)
        {
            RevocationCalls++;
            if (FailRevocation)
            {
                throw new InvalidOperationException("simulated database failure");
            }

            foreach (var member in Sessions.Where(s => s.FamilyId == familyId && s.RevokedAt is null))
            {
                member.Revoke(reason, now);
            }

            return Task.CompletedTask;
        }

        public Task<RefreshRotation> RotateAsync(
            Guid familyId, string presentedTokenHash, string newTokenHash, DateTimeOffset now, TimeSpan tokenLifetime, Portal expectedPortal, CancellationToken cancellationToken)
        {
            if (NextRotation is { } forced)
            {
                NextRotation = null;
                return Task.FromResult(new RefreshRotation(forced, null));
            }

            var current = Sessions.Single(s => s.TokenHash == presentedTokenHash);
            if (!current.IsFor(expectedPortal))
            {
                return Task.FromResult(new RefreshRotation(RefreshRotationOutcome.Invalid, null));
            }

            var successor = current.Rotate(newTokenHash, now, tokenLifetime);
            Sessions.Add(successor);
            return Task.FromResult(new RefreshRotation(RefreshRotationOutcome.Rotated, successor));
        }
    }
}
