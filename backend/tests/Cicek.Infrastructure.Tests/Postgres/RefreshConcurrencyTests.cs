using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Auth;
using Cicek.Domain.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.SharedKernel.Results;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>
/// Refresh, replay and logout racing on a real database. Rotation and family revocation take the same per-family advisory
/// lock, so every interleaving is forced the same way: one request is held inside its critical section (lock acquired, nothing
/// committed), the other is observed waiting on the lock through <c>pg_locks</c>, and only then is the first one released.
/// </summary>
[Collection(PostgresCollection.Name)]
public sealed class RefreshConcurrencyTests(PostgresTestDatabase database)
{
    private static readonly IOptions<RefreshTokenOptions> TokenOptions = Options.Create(new RefreshTokenOptions());

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static readonly TimeSpan Bound = PostgresSessions.Bound;

    [Fact]
    public async Task A_logout_waits_for_a_rotation_in_flight_and_then_revokes_its_successor()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);

        await using var refresh = await NewRequestAsync(services, hold: true);
        await using var logout = await NewRequestAsync(services);
        var refreshing = refresh.RefreshAsync(token);
        await refresh.HoldingLock.WaitAsync(Bound, Ct); // the rotation holds the family lock, nothing committed yet
        var loggingOut = logout.LogoutAsync(token);
        await database.WaitUntilBlockedAsync(logout.Pid, Ct, "advisory");
        Assert.False(loggingOut.IsCompleted);

        refresh.Release();
        var rotated = await refreshing.WaitAsync(Bound, Ct);
        await loggingOut.WaitAsync(Bound, Ct);

        Assert.True(rotated.IsSuccess);
        Assert.Equal(0, await UsableSessionsAsync(services, user)); // the successor created a moment earlier is revoked too
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await NewRefreshAsync(services, rotated.Value.RefreshToken)).Error);
    }

    [Fact]
    public async Task A_refresh_waits_for_a_logout_in_flight_and_is_then_refused_without_creating_a_session()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);

        await using var logout = await NewRequestAsync(services, hold: true);
        await using var refresh = await NewRequestAsync(services);
        var loggingOut = logout.LogoutAsync(token);
        await logout.HoldingLock.WaitAsync(Bound, Ct);
        var refreshing = refresh.RefreshAsync(token); // read the token as active before the logout commits
        await database.WaitUntilBlockedAsync(refresh.Pid, Ct, "advisory");

        logout.Release();
        await loggingOut.WaitAsync(Bound, Ct);
        var result = await refreshing.WaitAsync(Bound, Ct);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.Equal(0, await UsableSessionsAsync(services, user));
        Assert.Equal(1, await SessionsOfAsync(services, user)); // no successor was minted into the revoked family
        Assert.Equal(RefreshSessionRevocationReason.LoggedOut, await ReasonOfAsync(services, token));
    }

    [Fact]
    public async Task A_confirmed_replay_waits_for_a_rotation_of_the_head_and_revokes_the_new_successor_too()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var original = await SignInAsync(services, user);
        var otherDevice = await SignInAsync(services, user);
        var head = (await NewRefreshAsync(services, original)).Value.RefreshToken; // original is now consumed

        await using var rotation = await NewRequestAsync(services, hold: true);
        await using var replay = await NewRequestAsync(services);
        var rotating = rotation.RefreshAsync(head);
        await rotation.HoldingLock.WaitAsync(Bound, Ct);
        var replaying = replay.RefreshAsync(original);
        await database.WaitUntilBlockedAsync(replay.Pid, Ct, "advisory");

        rotation.Release();
        var rotated = await rotating.WaitAsync(Bound, Ct);
        var replayed = await replaying.WaitAsync(Bound, Ct);

        Assert.True(rotated.IsSuccess);
        Assert.Equal(AuthErrors.InvalidRefreshToken, replayed.Error);
        Assert.Equal(1, await UsableSessionsAsync(services, user)); // only the other device is left
        Assert.True((await NewRefreshAsync(services, otherDevice)).IsSuccess);
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await NewRefreshAsync(services, rotated.Value.RefreshToken)).Error);
    }

    [Fact]
    public async Task The_loser_of_a_rotation_race_is_superseded_and_the_winner_stays_signed_in()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);

        await using var winner = await NewRequestAsync(services, hold: true);
        await using var loser = await NewRequestAsync(services);
        var winning = winner.RefreshAsync(token);
        await winner.HoldingLock.WaitAsync(Bound, Ct);
        var losing = loser.RefreshAsync(token); // also read the token as active
        await database.WaitUntilBlockedAsync(loser.Pid, Ct, "advisory");

        winner.Release();
        var won = await winning.WaitAsync(Bound, Ct);
        var lost = await losing.WaitAsync(Bound, Ct);

        Assert.True(won.IsSuccess);
        Assert.Equal(AuthErrors.RefreshSuperseded, lost.Error); // not treated as a replay: the family is intact
        Assert.Equal(1, await UsableSessionsAsync(services, user));
        Assert.True((await NewRefreshAsync(services, won.Value.RefreshToken)).IsSuccess);
    }

    [Fact]
    public async Task Presenting_a_consumed_token_later_still_revokes_the_family_but_no_other_session()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);
        var otherDevice = await SignInAsync(services, user);
        var rotated = await NewRefreshAsync(services, token);

        var replay = await NewRefreshAsync(services, token);

        Assert.Equal(AuthErrors.InvalidRefreshToken, replay.Error);
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await NewRefreshAsync(services, rotated.Value.RefreshToken)).Error);
        Assert.True((await NewRefreshAsync(services, otherDevice)).IsSuccess);
    }

    [Fact]
    public async Task A_failure_inside_the_critical_section_rolls_back_everything_and_releases_the_lock()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);

        await using (var failing = await NewRequestAsync(services, failAfterLock: true))
        {
            await Assert.ThrowsAsync<InvalidOperationException>(() => failing.LogoutAsync(token));
        }

        Assert.Equal(1, await UsableSessionsAsync(services, user)); // nothing was revoked, and nobody was told it was
        await NewLogoutAsync(services, token).WaitAsync(Bound, Ct); // the lock was released: the next sign-out is not blocked
        Assert.Equal(0, await UsableSessionsAsync(services, user));
    }

    [Fact]
    public async Task A_revocation_that_cannot_get_the_lock_in_time_fails_as_contention_and_changes_nothing()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);
        var familyId = await FamilyOfAsync(services, token);
        var (holderConnection, holderTransaction) = await HoldFamilyLockAsync(familyId);
        await using var _ = holderConnection;

        await using var logout = await NewRequestAsync(services, lockTimeout: TimeSpan.FromMilliseconds(300));
        var error = await Assert.ThrowsAnyAsync<Exception>(() => logout.LogoutAsync(token));

        var classified = new PostgresErrorClassifier().Classify(error);
        Assert.Equal(DatabaseFailureKind.TransientContention, classified?.Kind);
        Assert.Equal(1, await UsableSessionsAsync(services, user)); // not revoked, and not reported as revoked

        await holderTransaction.RollbackAsync(Ct);
        await NewLogoutAsync(services, token).WaitAsync(Bound, Ct);
        Assert.Equal(0, await UsableSessionsAsync(services, user));
    }

    [Fact]
    public async Task The_family_lock_does_not_hold_up_other_families()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var held = await SignInAsync(services, user);
        var free = await SignInAsync(services, user);
        var (holderConnection, _) = await HoldFamilyLockAsync(await FamilyOfAsync(services, held));
        await using var holderGuard = holderConnection;

        await NewLogoutAsync(services, free).WaitAsync(Bound, Ct); // a different family completes while the first is locked

        Assert.Equal(1, await UsableSessionsAsync(services, user));
    }

    [Fact]
    public async Task Revoking_the_same_family_twice_succeeds_both_times_changes_nothing_the_second_time_and_spares_other_families()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);
        var otherFamily = await SignInAsync(services, user); // another sign-in of the same account: a family of its own

        await NewLogoutAsync(services, token).WaitAsync(Bound, Ct);
        Assert.Equal(RefreshSessionRevocationReason.LoggedOut, await ReasonOfAsync(services, token));
        var revokedAt = await RevokedAtOfAsync(services, token);
        Assert.NotNull(revokedAt);

        await NewLogoutAsync(services, token).WaitAsync(Bound, Ct); // the repeat after an answer that never arrived

        Assert.Equal(RefreshSessionRevocationReason.LoggedOut, await ReasonOfAsync(services, token)); // the first reason is kept
        Assert.Equal(revokedAt, await RevokedAtOfAsync(services, token)); // and so is the first revocation time: nothing was rewritten
        Assert.Equal(1, await UsableSessionsAsync(services, user)); // only the other family is left
        Assert.True((await NewRefreshAsync(services, otherFamily)).IsSuccess);
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await NewRefreshAsync(services, token)).Error);
    }

    [Fact]
    public async Task Revoking_with_an_already_rotated_token_revokes_the_current_successor_and_a_repeat_is_harmless()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var original = await SignInAsync(services, user);
        var head = (await NewRefreshAsync(services, original)).Value.RefreshToken; // original is consumed, head is current

        var rotatedAt = await RevokedAtOfAsync(services, original);

        await NewLogoutAsync(services, original).WaitAsync(Bound, Ct); // presenting the consumed token still names the family
        var headRevokedAt = await RevokedAtOfAsync(services, head);
        Assert.NotNull(headRevokedAt);
        await NewLogoutAsync(services, original).WaitAsync(Bound, Ct);
        await NewLogoutAsync(services, head).WaitAsync(Bound, Ct);
        Assert.Equal(headRevokedAt, await RevokedAtOfAsync(services, head)); // the repeats changed nothing
        Assert.Equal(rotatedAt, await RevokedAtOfAsync(services, original));

        Assert.Equal(0, await UsableSessionsAsync(services, user));
        Assert.Equal(RefreshSessionRevocationReason.Rotated, await ReasonOfAsync(services, original)); // history is not rewritten
        Assert.Equal(RefreshSessionRevocationReason.LoggedOut, await ReasonOfAsync(services, head));
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await NewRefreshAsync(services, head)).Error);
    }

    // ---- infrastructure ----

    private ServiceProvider Services() => PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration());

    private static async Task<UserAccount> CustomerAsync(ServiceProvider services)
    {
        await using var scope = services.CreateAsyncScope();
        var accounts = scope.ServiceProvider.GetRequiredService<IUserAccounts>();
        var created = await accounts.CreateCustomerAsync($"refresh.{Guid.NewGuid():N}@example.com", "correct-horse-battery", Ct);
        Assert.True(created.IsSuccess);
        return created.Value;
    }

    private static async Task<string> SignInAsync(ServiceProvider services, UserAccount user)
    {
        await using var scope = services.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<IRefreshSessionStore>();
        return (await Issuer(store).StartAsync(user, Ct)).RefreshToken;
    }

    private static async Task<Result<AuthSessionDto>> NewRefreshAsync(ServiceProvider services, string token)
    {
        await using var request = await NewRequestAsync(services);
        return await request.RefreshAsync(token);
    }

    private static async Task NewLogoutAsync(ServiceProvider services, string token)
    {
        await using var request = await NewRequestAsync(services);
        await request.LogoutAsync(token);
    }

    private static async Task<Request> NewRequestAsync(
        ServiceProvider services, bool hold = false, bool failAfterLock = false, TimeSpan? lockTimeout = null)
    {
        var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var pid = await PostgresSessions.PinSessionAsync(db, Ct);
        return new Request(scope, db, pid, hold, failAfterLock, lockTimeout);
    }

    private static async Task<int> UsableSessionsAsync(ServiceProvider services, UserAccount user)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions
            .CountAsync(s => s.UserId == user.Id && s.RevokedAt == null, Ct);
    }

    private static async Task<int> SessionsOfAsync(ServiceProvider services, UserAccount user)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions.CountAsync(s => s.UserId == user.Id, Ct);
    }

    private static async Task<RefreshSessionRevocationReason?> ReasonOfAsync(ServiceProvider services, string token)
    {
        await using var scope = services.CreateAsyncScope();
        var hash = RefreshTokenSecrets.Hash(token);
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions
            .Where(s => s.TokenHash == hash).Select(s => s.RevocationReason).SingleAsync(Ct);
    }

    private static async Task<DateTimeOffset?> RevokedAtOfAsync(ServiceProvider services, string token)
    {
        await using var scope = services.CreateAsyncScope();
        var hash = RefreshTokenSecrets.Hash(token);
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions
            .Where(s => s.TokenHash == hash).Select(s => s.RevokedAt).SingleAsync(Ct);
    }

    private static async Task<Guid> FamilyOfAsync(ServiceProvider services, string token)
    {
        await using var scope = services.CreateAsyncScope();
        var hash = RefreshTokenSecrets.Hash(token);
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions
            .Where(s => s.TokenHash == hash).Select(s => s.FamilyId).SingleAsync(Ct);
    }

    /// <summary>A raw session that holds the family lock exactly as the store takes it (same key derivation, in SQL).</summary>
    private async Task<(NpgsqlConnection Connection, NpgsqlTransaction Transaction)> HoldFamilyLockAsync(Guid familyId)
    {
        var connection = new NpgsqlConnection(database.RequiredSettings.AppConnectionString());
        await connection.OpenAsync(Ct);
        var transaction = await connection.BeginTransactionAsync(Ct);
        await using var command = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended('refresh_family:' || @id::text, 0))", connection, transaction);
        command.Parameters.AddWithValue("id", familyId);
        await command.ExecuteNonQueryAsync(Ct);
        return (connection, transaction);
    }

    private static AuthSessionIssuer Issuer(IRefreshSessionStore store) => new(new StubTokenIssuer(), store, TimeProvider.System, TokenOptions);

    private sealed class StubTokenIssuer : IAccessTokenIssuer
    {
        public AccessToken Issue(UserAccount account) => new("access", DateTimeOffset.UtcNow.AddMinutes(10));
    }

    /// <summary>One request with its own scope and pinned database session; it can be held inside its critical section.</summary>
    private sealed class Request : IAsyncDisposable
    {
        private readonly AsyncServiceScope _scope;
        private readonly RefreshSessionStore _store;
        private readonly TaskCompletionSource _holding = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _release = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Request(AsyncServiceScope scope, AppDbContext db, int pid, bool hold, bool failAfterLock, TimeSpan? lockTimeout)
        {
            _scope = scope;
            Pid = pid;
            _store = new RefreshSessionStore(db)
            {
                LockTimeout = lockTimeout ?? RefreshSessionStore.DefaultLockTimeout,
                AfterLockAcquired = async () =>
                {
                    if (failAfterLock)
                    {
                        throw new InvalidOperationException("simulated failure inside the critical section");
                    }

                    if (hold)
                    {
                        _holding.TrySetResult();
                        await _release.Task.WaitAsync(Bound, Ct);
                    }
                },
            };
        }

        public int Pid { get; }

        public Task HoldingLock => _holding.Task;

        public void Release() => _release.TrySetResult();

        public Task<Result<AuthSessionDto>> RefreshAsync(string token) =>
            Task.Run(() => new RefreshTokensHandler(
                _store,
                _scope.ServiceProvider.GetRequiredService<IUserAccounts>(),
                Issuer(_store),
                TimeProvider.System,
                TokenOptions,
                NullLogger<RefreshTokensHandler>.Instance).HandleAsync(new RefreshTokensCommand(token), Ct), Ct);

        public Task LogoutAsync(string token) =>
            Task.Run(() => new LogoutHandler(_store, TimeProvider.System).HandleAsync(new LogoutCommand(token), Ct), Ct);

        public ValueTask DisposeAsync() => _scope.DisposeAsync();
    }
}
