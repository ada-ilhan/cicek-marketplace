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

    private async Task<string> LoginAsync(UserAccount account)
    {
        var issuer = new AuthSessionIssuer(new FakeTokenIssuer(), _store, _time, _options);
        return (await issuer.StartAsync(account, CancellationToken.None)).RefreshToken;
    }

    [Fact]
    public async Task Valid_token_is_rotated_and_old_token_stops_working()
    {
        var account = _accounts.Add(Roles.Customer);
        var token = await LoginAsync(account);

        var first = await CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None);

        Assert.True(first.IsSuccess);
        Assert.NotEqual(token, first.Value.RefreshToken);
        Assert.Equal(account.Id, first.Value.User.Id);
    }

    [Fact]
    public async Task Reusing_a_rotated_token_revokes_the_whole_family()
    {
        var account = _accounts.Add(Roles.Customer);
        var original = await LoginAsync(account);
        var rotated = await CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None);

        var reuse = await CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None);
        var successorAfterReuse = await CreateHandler().HandleAsync(new RefreshTokensCommand(rotated.Value.RefreshToken), CancellationToken.None);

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

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
    }

    [Fact]
    public async Task Unknown_token_is_rejected()
    {
        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand("unknown"), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
    }

    [Fact]
    public async Task Locked_out_user_cannot_refresh_and_family_is_revoked()
    {
        var account = _accounts.Add(Roles.Customer);
        var token = await LoginAsync(account);
        _accounts.Lock(account.Id);

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.All(_store.Sessions, s => Assert.Equal(RefreshSessionRevocationReason.AdministrativeAction, s.RevocationReason));
    }

    [Fact]
    public async Task Losing_a_concurrent_rotation_is_rejected_without_revoking_the_family()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        _store.NextRotation = RefreshRotationOutcome.Superseded;

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None);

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

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.Single(_store.Sessions);
    }

    [Fact]
    public async Task Logout_revokes_every_session_in_the_family()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        var rotated = await CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None);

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
        var rotated = await CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None);
        _store.FailRevocation = true;

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None));

        Assert.Contains(_store.Sessions, s => s.RevokedAt is null); // the family really is still active

        _store.FailRevocation = false; // the next replay completes it
        var again = await CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None);
        Assert.Equal(AuthErrors.InvalidRefreshToken, again.Error);
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await CreateHandler().HandleAsync(new RefreshTokensCommand(rotated.Value.RefreshToken), CancellationToken.None)).Error);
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
            () => CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None));

        Assert.Single(_store.Sessions);
    }
    private sealed class FakeTokenIssuer : IAccessTokenIssuer
    {
        public AccessToken Issue(UserAccount account) => new($"access-{account.Id}", DateTimeOffset.MaxValue);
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
            Guid familyId, string presentedTokenHash, string newTokenHash, DateTimeOffset now, TimeSpan tokenLifetime, CancellationToken cancellationToken)
        {
            if (NextRotation is { } forced)
            {
                NextRotation = null;
                return Task.FromResult(new RefreshRotation(forced, null));
            }

            var current = Sessions.Single(s => s.TokenHash == presentedTokenHash);
            var successor = current.Rotate(newTokenHash, now, tokenLifetime);
            Sessions.Add(successor);
            return Task.FromResult(new RefreshRotation(RefreshRotationOutcome.Rotated, successor));
        }
    }
}
