using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Auth;
using Cicek.Domain.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.SharedKernel.Results;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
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

    private static async Task<string> SignInAsync(ServiceProvider services, UserAccount user, Portal portal = Portal.Customer)
    {
        await using var scope = services.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<IRefreshSessionStore>();
        return (await Issuer(store).StartAsync(user, portal, Ct)).RefreshToken;
    }

    private static async Task<Result<AuthSessionDto>> NewRefreshAsync(ServiceProvider services, string token, string portal = PortalNames.Customer)
    {
        await using var request = await NewRequestAsync(services);
        return await request.RefreshAsync(token, portal);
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

    // ---- Portal binding ---------------------------------------------------------------------------------------------

    [Fact]
    public async Task Rotation_keeps_the_portal_of_the_family_in_the_stored_rows()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user, Portal.Seller);

        var rotated = await NewRefreshAsync(services, token, PortalNames.Seller);

        Assert.True(rotated.IsSuccess);
        Assert.Equal(["seller", "seller"], await PortalsOfFamilyAsync(await FamilyOfAsync(services, token)));
    }

    [Theory]
    [InlineData("seller")]
    [InlineData("admin")]
    public async Task An_active_token_presented_for_another_portal_changes_nothing_in_the_database(string requested)
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user, Portal.Customer);
        var before = await RowVersionOfAsync(token);

        var result = await NewRefreshAsync(services, token, requested);

        Assert.Equal(AuthErrors.InvalidRefreshToken, result.Error);
        Assert.Equal(before, await RowVersionOfAsync(token)); // not even an updated row version
        Assert.Equal(1, await SessionsOfAsync(services, user));
        Assert.Equal(1, await UsableSessionsAsync(services, user));
        Assert.True((await NewRefreshAsync(services, token)).IsSuccess); // and the right portal still works afterwards
    }

    [Fact]
    public async Task An_active_legacy_row_without_a_portal_is_refused_for_every_portal_and_never_rotated()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);
        await MakeFamilyLegacyAsync(await FamilyOfAsync(services, token));
        var before = await RowVersionOfAsync(token);

        foreach (var portal in new[] { "customer", "seller", "admin" })
        {
            Assert.Equal(AuthErrors.InvalidRefreshToken, (await NewRefreshAsync(services, token, portal)).Error);
        }

        Assert.Equal(before, await RowVersionOfAsync(token));
        Assert.Equal(1, await SessionsOfAsync(services, user));
        Assert.Equal(1, await UsableSessionsAsync(services, user)); // untouched: it simply never yields credentials
    }

    [Fact]
    public async Task A_legacy_family_is_revocable_by_logout_and_by_replay()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var loggedOut = await SignInAsync(services, user);
        await MakeFamilyLegacyAsync(await FamilyOfAsync(services, loggedOut));
        var replayed = await SignInAsync(services, user);
        var head = (await NewRefreshAsync(services, replayed)).Value.RefreshToken;
        await MakeFamilyLegacyAsync(await FamilyOfAsync(services, replayed));

        await NewLogoutAsync(services, loggedOut);
        var replay = await NewRefreshAsync(services, replayed);

        Assert.Equal(RefreshSessionRevocationReason.LoggedOut, await ReasonOfAsync(services, loggedOut));
        Assert.Equal(AuthErrors.InvalidRefreshToken, replay.Error);
        Assert.Equal(RefreshSessionRevocationReason.ReuseDetected, await ReasonOfAsync(services, head)); // the legacy head was revoked too
        Assert.Equal(0, await UsableSessionsAsync(services, user));
    }

    [Theory]
    [InlineData("seller")]
    [InlineData("admin")]
    public async Task Replaying_a_consumed_token_through_another_portal_still_revokes_the_whole_family(string requested)
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var original = await SignInAsync(services, user, Portal.Customer);
        var head = (await NewRefreshAsync(services, original)).Value.RefreshToken;

        var replay = await NewRefreshAsync(services, original, requested);

        Assert.Equal(AuthErrors.InvalidRefreshToken, replay.Error);
        Assert.Equal(RefreshSessionRevocationReason.ReuseDetected, await ReasonOfAsync(services, head));
        Assert.Equal(0, await UsableSessionsAsync(services, user));
    }

    [Fact]
    public async Task A_wrong_portal_request_is_refused_without_waiting_for_the_family_lock()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user, Portal.Customer);

        await using var rotation = await NewRequestAsync(services, hold: true);
        await using var wrong = await NewRequestAsync(services);
        var rotating = rotation.RefreshAsync(token);
        await rotation.HoldingLock.WaitAsync(Bound, Ct);

        var refused = await wrong.RefreshAsync(token, PortalNames.Admin).WaitAsync(Bound, Ct); // completes while the lock is held

        Assert.Equal(AuthErrors.InvalidRefreshToken, refused.Error);
        rotation.Release();
        Assert.True((await rotating.WaitAsync(Bound, Ct)).IsSuccess);
        Assert.Equal(1, await UsableSessionsAsync(services, user));
    }

    [Fact]
    public async Task A_customer_family_and_a_seller_family_of_one_account_are_independent_under_replay_and_logout()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var customer = await SignInAsync(services, user, Portal.Customer);
        var seller = await SignInAsync(services, user, Portal.Seller);
        var customerHead = (await NewRefreshAsync(services, customer)).Value.RefreshToken;

        await NewRefreshAsync(services, customer); // replay of the customer family
        var sellerRefresh = await NewRefreshAsync(services, seller, PortalNames.Seller);

        Assert.Equal(RefreshSessionRevocationReason.ReuseDetected, await ReasonOfAsync(services, customerHead));
        Assert.True(sellerRefresh.IsSuccess);
        await NewLogoutAsync(services, sellerRefresh.Value.RefreshToken);
        Assert.Equal(0, await UsableSessionsAsync(services, user));
    }

    [Fact]
    public async Task A_stored_portal_cannot_be_changed_through_the_data_model()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user, Portal.Customer);

        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var hash = RefreshTokenSecrets.Hash(token);
        var session = await db.RefreshSessions.SingleAsync(s => s.TokenHash == hash, Ct);

        // EF refuses either when the change is detected or when it is saved; both happen inside this block.
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
        {
            db.Entry(session).Property(s => s.Portal).CurrentValue = Portal.Admin;
            await db.SaveChangesAsync(Ct);
        });
        Assert.Equal(["customer"], await PortalsOfFamilyAsync(session.FamilyId));
    }

    private async Task<string[]> PortalsOfFamilyAsync(Guid familyId)
    {
        await using var connection = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await connection.OpenAsync(Ct);
        await using var command = new NpgsqlCommand("SELECT coalesce(portal, '<null>') FROM cicek.idn_refresh_sessions WHERE family_id = @f ORDER BY created_at, id", connection);
        command.Parameters.AddWithValue("f", familyId);
        var values = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(Ct);
        while (await reader.ReadAsync(Ct))
        {
            values.Add(reader.GetString(0));
        }

        return [.. values];
    }

    private async Task<string> RowVersionOfAsync(string token)
    {
        await using var connection = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await connection.OpenAsync(Ct);
        await using var command = new NpgsqlCommand("SELECT xmin::text FROM cicek.idn_refresh_sessions WHERE token_hash = @h", connection);
        command.Parameters.AddWithValue("h", RefreshTokenSecrets.Hash(token));
        return (string)(await command.ExecuteScalarAsync(Ct))!;
    }

    /// <summary>Rewrites a family into the shape of rows created before portal binding (the application can no longer write one).</summary>
    private async Task MakeFamilyLegacyAsync(Guid familyId)
    {
        await using var connection = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await connection.OpenAsync(Ct);
        await using var command = new NpgsqlCommand("UPDATE cicek.idn_refresh_sessions SET portal = NULL WHERE family_id = @f", connection);
        command.Parameters.AddWithValue("f", familyId);
        Assert.True(await command.ExecuteNonQueryAsync(Ct) >= 1);
    }
    // ---- Schema, constraint and migration ---------------------------------------------------------------------------

    private const string PreviousMigration = "20261223140000_AddShopSubmissions";
    private const string PortalMigration = "20261224090000_AddRefreshSessionPortal";

    [Fact]
    public async Task The_portal_column_is_a_nullable_case_sensitive_varchar_16_with_a_check_constraint()
    {
        database.SkipIfUnavailable();

        var column = await OwnerRowAsync("""
            SELECT data_type || '|' || character_maximum_length || '|' || is_nullable || '|' || coalesce(collation_name, '<default>') || '|' || coalesce(column_default, '<none>')
            FROM information_schema.columns WHERE table_schema = 'cicek' AND table_name = 'idn_refresh_sessions' AND column_name = 'portal'
            """);
        var check = await OwnerRowAsync("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ck_idn_refresh_sessions_portal'");

        Assert.Equal("character varying|16|YES|C|<none>", column);
        Assert.Contains("customer", check, StringComparison.Ordinal);
        Assert.Contains("seller", check, StringComparison.Ordinal);
        Assert.Contains("admin", check, StringComparison.Ordinal);
        Assert.Contains("IS NULL", check, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData("Customer", true)]
    [InlineData("SELLER", true)]
    [InlineData("Admin", true)]
    [InlineData("", true)]
    [InlineData(" customer", true)]
    [InlineData("customer ", true)]
    [InlineData("all", true)]
    [InlineData("administrator", true)]
    [InlineData("customer", false)]
    [InlineData("seller", false)]
    [InlineData("admin", false)]
    [InlineData(null, false)]
    public async Task The_database_accepts_only_null_or_the_three_exact_values_from_either_access_path(string? value, bool rejected)
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user);

        foreach (var connectionString in new[] { database.RequiredSettings.OwnerConnectionString(), database.RequiredSettings.AppConnectionString() })
        {
            await using var connection = new NpgsqlConnection(connectionString);
            await connection.OpenAsync(Ct);
            await using var transaction = await connection.BeginTransactionAsync(Ct); // always rolled back
            await using var command = new NpgsqlCommand("UPDATE cicek.idn_refresh_sessions SET portal = @p WHERE token_hash = @h", connection, transaction);
            command.Parameters.AddWithValue("p", (object?)value ?? DBNull.Value);
            command.Parameters.AddWithValue("h", RefreshTokenSecrets.Hash(token));

            if (rejected)
            {
                var failure = await Assert.ThrowsAsync<PostgresException>(() => command.ExecuteNonQueryAsync(Ct));
                Assert.Equal(PostgresErrorCodes.CheckViolation, failure.SqlState);
            }
            else
            {
                Assert.Equal(1, await command.ExecuteNonQueryAsync(Ct));
            }

            await transaction.RollbackAsync(Ct);
        }
    }

    [Fact]
    public async Task The_runtime_role_keeps_table_level_update_so_portal_immutability_is_an_application_invariant_not_a_database_one()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var token = await SignInAsync(services, user, Portal.Customer);

        await using var connection = new NpgsqlConnection(database.RequiredSettings.AppConnectionString());
        await connection.OpenAsync(Ct);
        await using var transaction = await connection.BeginTransactionAsync(Ct);
        await using var command = new NpgsqlCommand("UPDATE cicek.idn_refresh_sessions SET portal = 'admin' WHERE token_hash = @h", connection, transaction);
        command.Parameters.AddWithValue("h", RefreshTokenSecrets.Hash(token));

        // Documented limitation (no trigger and no column-level grant by design): only the domain, the handlers and EF protect it.
        Assert.Equal(1, await command.ExecuteNonQueryAsync(Ct));
        await transaction.RollbackAsync(Ct);
    }

    [Fact]
    public async Task Upgrading_a_populated_schema_keeps_every_legacy_row_without_a_portal_and_such_rows_never_yield_credentials()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var user = await CustomerAsync(services);
        var active = await SignInAsync(services, user);
        var rotatedOriginal = await SignInAsync(services, user);
        var rotatedHead = (await NewRefreshAsync(services, rotatedOriginal)).Value.RefreshToken;
        var sessionsBefore = await SessionsOfAsync(services, user);

        await MigrateOwnerAsync(PreviousMigration); // the accepted pre-portal schema; the column and its data are gone
        try
        {
            Assert.Equal(0, await OwnerCountAsync("SELECT count(*) FROM information_schema.columns WHERE table_schema = 'cicek' AND table_name = 'idn_refresh_sessions' AND column_name = 'portal'"));
            Assert.Equal(0, await OwnerCountAsync($"SELECT count(*) FROM cicek.__ef_migrations_history WHERE \"MigrationId\" = '{PortalMigration}'"));
        }
        finally
        {
            await MigrateOwnerAsync(null); // upgrade to the latest migration
        }

        Assert.Equal(1, await OwnerCountAsync($"SELECT count(*) FROM cicek.__ef_migrations_history WHERE \"MigrationId\" = '{PortalMigration}'"));
        Assert.Equal(sessionsBefore, await SessionsOfAsync(services, user)); // every row survived
        Assert.Equal(sessionsBefore, await OwnerCountAsync($"SELECT count(*) FROM cicek.idn_refresh_sessions WHERE user_id = '{user.Id}' AND portal IS NULL"));

        // Legacy active session: refused for every portal, untouched, and revocable.
        foreach (var portal in new[] { "customer", "seller", "admin" })
        {
            Assert.Equal(AuthErrors.InvalidRefreshToken, (await NewRefreshAsync(services, active, portal)).Error);
        }

        Assert.Equal(sessionsBefore, await SessionsOfAsync(services, user));
        // Legacy replay: the consumed token still revokes its whole (legacy) family.
        Assert.Equal(AuthErrors.InvalidRefreshToken, (await NewRefreshAsync(services, rotatedOriginal)).Error);
        Assert.Equal(RefreshSessionRevocationReason.ReuseDetected, await ReasonOfAsync(services, rotatedHead));
        await NewLogoutAsync(services, active);
        Assert.Equal(RefreshSessionRevocationReason.LoggedOut, await ReasonOfAsync(services, active));
        Assert.Equal(0, await UsableSessionsAsync(services, user));

        // New sessions carry a portal; deploying again changes nothing.
        var fresh = await SignInAsync(services, user, Portal.Seller);
        Assert.Equal(["seller"], await PortalsOfFamilyAsync(await FamilyOfAsync(services, fresh)));
        await using var ownerServices = PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration());
        await using var scope = ownerServices.CreateAsyncScope();
        var again = await scope.ServiceProvider.GetRequiredService<DatabaseDeployment>().DeployAsync(database.RequiredSettings.RuntimeRole, Ct);
        Assert.Empty(again.AppliedMigrations);
        Assert.Equal(0, again.GrantChanges);
    }

    [Fact]
    public async Task The_migration_gives_up_with_a_lock_timeout_instead_of_queueing_behind_a_long_transaction_and_leaves_nothing_half_applied()
    {
        database.SkipIfUnavailable();
        await MigrateOwnerAsync(PreviousMigration);
        try
        {
            await using var blocker = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
            await blocker.OpenAsync(Ct);
            await using var reading = await blocker.BeginTransactionAsync(Ct);
            await using (var read = new NpgsqlCommand("SELECT count(*) FROM cicek.idn_refresh_sessions", blocker, reading))
            {
                await read.ExecuteScalarAsync(Ct); // ACCESS SHARE held until the end of this transaction
            }

            var failure = await Assert.ThrowsAnyAsync<Exception>(() => MigrateOwnerAsync(null));

            PostgresException? postgres = null;
            for (var current = failure; current is not null && postgres is null; current = current.InnerException)
            {
                postgres = current as PostgresException;
            }

            Assert.NotNull(postgres);
            Assert.Equal(PostgresErrorCodes.LockNotAvailable, postgres.SqlState);
            await reading.RollbackAsync(Ct);
            Assert.Equal(0, await OwnerCountAsync("SELECT count(*) FROM information_schema.columns WHERE table_schema = 'cicek' AND table_name = 'idn_refresh_sessions' AND column_name = 'portal'"));
            Assert.Equal(0, await OwnerCountAsync($"SELECT count(*) FROM cicek.__ef_migrations_history WHERE \"MigrationId\" = '{PortalMigration}'"));
        }
        finally
        {
            await MigrateOwnerAsync(null);
        }

        Assert.Equal(1, await OwnerCountAsync($"SELECT count(*) FROM cicek.__ef_migrations_history WHERE \"MigrationId\" = '{PortalMigration}'"));
    }

    [Fact]
    public async Task The_model_and_the_migrations_agree_after_the_portal_migration()
    {
        database.SkipIfUnavailable();
        await using var ownerServices = PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration());
        await using var scope = ownerServices.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        Assert.False(db.Database.HasPendingModelChanges());
        Assert.Empty(await db.Database.GetPendingMigrationsAsync(Ct));
    }

    private async Task MigrateOwnerAsync(string? target)
    {
        await using var ownerServices = PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration());
        await using var scope = ownerServices.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        try
        {
            await db.GetService<IMigrator>().MigrateAsync(target, Ct);
        }
        finally
        {
            NpgsqlConnection.ClearAllPools(); // cached plans must not outlive the schema change, even when it failed
        }
    }

    private async Task<string> OwnerRowAsync(string sql)
    {
        await using var connection = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await connection.OpenAsync(Ct);
        await using var command = new NpgsqlCommand(sql, connection);
        return (string)(await command.ExecuteScalarAsync(Ct))!;
    }

    private async Task<int> OwnerCountAsync(string sql)
    {
        await using var connection = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await connection.OpenAsync(Ct);
        await using var command = new NpgsqlCommand(sql, connection);
        return Convert.ToInt32(await command.ExecuteScalarAsync(Ct), System.Globalization.CultureInfo.InvariantCulture);
    }
    private static AuthSessionIssuer Issuer(IRefreshSessionStore store) => new(new StubTokenIssuer(), store, TimeProvider.System, TokenOptions);

    private sealed class StubTokenIssuer : IAccessTokenIssuer
    {
        public AccessToken Issue(UserAccount account, Portal portal) => new("access", DateTimeOffset.UtcNow.AddMinutes(10));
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

        public Task<Result<AuthSessionDto>> RefreshAsync(string token, string portal = PortalNames.Customer) =>
            Task.Run(() => new RefreshTokensHandler(
                _store,
                _scope.ServiceProvider.GetRequiredService<IUserAccounts>(),
                Issuer(_store),
                TimeProvider.System,
                TokenOptions,
                NullLogger<RefreshTokensHandler>.Instance).HandleAsync(new RefreshTokensCommand(token, portal), Ct), Ct);

        public Task LogoutAsync(string token) =>
            Task.Run(() => new LogoutHandler(_store, TimeProvider.System).HandleAsync(new LogoutCommand(token), Ct), Ct);

        public ValueTask DisposeAsync() => _scope.DisposeAsync();
    }
}
