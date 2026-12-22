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

    public RefreshTokensHandlerTests() =>
        _store.RotateHead = head => head.Rotate(RefreshTokenSecrets.Generate().Hash, _time.GetUtcNow(), _options.Value.TokenLifetime);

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
        _store.FailNextSaveWithConcurrencyConflict = true;

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None);

        Assert.False(result.IsSuccess);
        Assert.Equal(AuthErrors.RefreshSuperseded, result.Error);
        Assert.DoesNotContain(_store.Sessions, s => s.RevocationReason == RefreshSessionRevocationReason.ReuseDetected);
    }

    [Fact]
    public async Task A_conflict_caused_by_revocation_is_reported_as_an_invalid_session()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        var original = Assert.Single(_store.Sessions);
        _store.BeforeNextConflict = () =>
        {
            // What the database would show: the session was revoked (not rotated) by someone else.
            var revoked = RefreshSession.StartFamily(original.UserId, original.TokenHash, _time.GetUtcNow(), TimeSpan.FromDays(1), TimeSpan.FromDays(2));
            revoked.Revoke(RefreshSessionRevocationReason.LoggedOut, _time.GetUtcNow());
            _store.Sessions.Clear();
            _store.Sessions.Add(revoked);
        };
        _store.FailNextSaveWithConcurrencyConflict = true;

        var result = await CreateHandler().HandleAsync(new RefreshTokensCommand(token), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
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
    public async Task Logout_that_collides_with_a_rotation_still_revokes_the_successor()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        var original = Assert.Single(_store.Sessions);
        _store.AfterNextList = () =>
        {
            // Another request rotates the token between logout reading the family and writing it.
            _store.Sessions.Add(original.Rotate(RefreshTokenSecrets.Generate().Hash, _time.GetUtcNow(), _options.Value.TokenLifetime));
            _store.FailNextSaveWithConcurrencyConflict = true;
        };

        await new LogoutHandler(_store, _time).HandleAsync(new LogoutCommand(token), CancellationToken.None);

        Assert.Equal(2, _store.Sessions.Count);
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
        Assert.Contains(_store.Sessions, s => s.RevocationReason == RefreshSessionRevocationReason.LoggedOut);
    }

    [Fact]
    public async Task A_replay_whose_revocation_conflicts_twice_still_revokes_the_whole_family()
    {
        var original = await LoginAsync(_accounts.Add(Roles.Customer));
        await CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None); // original is now consumed
        _store.InjectedRotations = 2; // the head is rotated between reading the family and writing it, twice in a row

        var replay = await CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, replay.Error);
        Assert.Equal(4, _store.Sessions.Count); // original, its successor and the two injected successors
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
        Assert.Equal(3, _store.ListCalls);
    }

    [Fact]
    public async Task A_revocation_that_conflicts_on_every_attempt_is_bounded_fails_closed_and_is_completed_by_the_next_replay()
    {
        var original = await LoginAsync(_accounts.Add(Roles.Customer));
        await CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None);
        _store.InjectedRotations = 100;

        await Assert.ThrowsAsync<ConcurrencyConflictException>(
            () => CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None));

        Assert.Equal(RefreshFamilyRevocation.MaxAttempts, _store.ListCalls); // bounded: no unbounded retry
        Assert.Contains(_store.Sessions, s => s.RevokedAt is null); // fails closed, never reported as success

        _store.InjectedRotations = 0;
        var secondReplay = await CreateHandler().HandleAsync(new RefreshTokensCommand(original), CancellationToken.None);

        Assert.Equal(AuthErrors.InvalidRefreshToken, secondReplay.Error);
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
    }

    [Fact]
    public async Task A_logout_whose_revocation_conflicts_twice_still_revokes_every_successor()
    {
        var token = await LoginAsync(_accounts.Add(Roles.Customer));
        _store.InjectedRotations = 2;

        await new LogoutHandler(_store, _time).HandleAsync(new LogoutCommand(token), CancellationToken.None);

        Assert.Equal(3, _store.Sessions.Count);
        Assert.All(_store.Sessions, s => Assert.NotNull(s.RevokedAt));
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

    private sealed class InMemorySessionStore : IRefreshSessionStore
    {
        private readonly List<RefreshSession> _pending = [];

        public List<RefreshSession> Sessions { get; } = [];

        public bool FailNextSaveWithConcurrencyConflict { get; set; }

        public Action? AfterNextList { get; set; }

        public Action? BeforeNextConflict { get; set; }

        /// <summary>Number of upcoming reads after which another request rotates the family's head (making the next save conflict).</summary>
        public int InjectedRotations { get; set; }

        public int ListCalls { get; private set; }

        public Func<RefreshSession, RefreshSession>? RotateHead { get; set; }

        public Task<RefreshSession?> FindByTokenHashAsync(string tokenHash, CancellationToken cancellationToken) =>
            Task.FromResult(Sessions.SingleOrDefault(s => s.TokenHash == tokenHash));

        public Task<IReadOnlyList<RefreshSession>> ListUnrevokedInFamilyAsync(Guid familyId, CancellationToken cancellationToken)
        {
            var snapshot = Sessions.Where(s => s.FamilyId == familyId && s.RevokedAt is null).ToList();
            ListCalls++;
            if (InjectedRotations > 0 && snapshot.Count > 0)
            {
                InjectedRotations--;
                Sessions.Add(RotateHead!(snapshot[^1]));
                FailNextSaveWithConcurrencyConflict = true;
            }

            var hook = AfterNextList;
            AfterNextList = null;
            hook?.Invoke();
            return Task.FromResult<IReadOnlyList<RefreshSession>>(snapshot);
        }

        public void Add(RefreshSession session) => _pending.Add(session);

        public Task SaveChangesAsync(CancellationToken cancellationToken)
        {
            if (FailNextSaveWithConcurrencyConflict)
            {
                FailNextSaveWithConcurrencyConflict = false;
                _pending.Clear();
                BeforeNextConflict?.Invoke();
                BeforeNextConflict = null;
                throw new ConcurrencyConflictException("simulated");
            }

            Sessions.AddRange(_pending);
            _pending.Clear();
            return Task.CompletedTask;
        }
    }
}
