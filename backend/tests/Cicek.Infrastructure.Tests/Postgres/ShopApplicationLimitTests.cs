using System.Data;
using Cicek.Application;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Common;
using Cicek.Application.Shops;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.Infrastructure.Persistence.Migrations;
using Cicek.SharedKernel.Results;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Migrations.Operations;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Npgsql;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>
/// The shop application policy on real PostgreSQL: one pending application and three submissions per rolling 24 hours per
/// applicant, enforced under a per-applicant advisory lock. Interleavings are forced with independent sessions (the holder keeps
/// the applicant lock, the competitor is observed waiting on it in <c>pg_locks</c>, only then is the holder committed); no sleep
/// decides an outcome and the 15 s bound only turns a hang into a failure.
/// </summary>
[Collection(PostgresCollection.Name)]
public sealed class ShopApplicationLimitTests(PostgresTestDatabase database)
{
    private static readonly DateTimeOffset T0 = new(2030, 1, 1, 8, 0, 0, TimeSpan.Zero);
    private static readonly TimeSpan Bound = PostgresSessions.Bound;

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static ShopProfileRequest Profile() =>
        new($"Limit Shop {Guid.NewGuid():N}"[..30], "Taze çiçekler", "shop@example.com", "+905551112233", "Bağdat Cad. 1", "Kadıköy", "İstanbul", "34710");

    private ServiceProvider AppServices(TimeProvider clock) =>
        PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration(), services =>
        {
            services.AddSingleton(clock);
            services.AddApplication();
            services.AddOptions<MarketplaceOptions>();
        });

    private static async Task<Guid> NewUserAsync(ServiceProvider services)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var user = new AppUser { UserName = $"applicant.{Guid.NewGuid():N}", Email = "a@example.com", CreatedAt = T0 };
        db.Users.Add(user);
        await db.SaveChangesAsync(Ct);
        return user.Id;
    }

    private static async Task<Result<ShopManagementDto>> ApplyAsync(ServiceProvider services, Guid user)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<ApplyForShopHandler>().HandleAsync(user, Profile(), Ct);
    }

    private static async Task<Guid> ApplyOkAsync(ServiceProvider services, Guid user)
    {
        var result = await ApplyAsync(services, user);
        Assert.True(result.IsSuccess, result.IsSuccess ? null : result.Error!.Code);
        return result.Value.Id;
    }

    private static async Task<Result<ShopManagementDto>> ResubmitAsync(ServiceProvider services, Guid shopId, Guid user)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<ResubmitShopHandler>().HandleAsync(shopId, user, Ct);
    }

    private static async Task<Result<ShopManagementDto>> ActAsync(ServiceProvider services, Guid shopId, Guid admin, AdminShopAction action)
    {
        await using var scope = services.CreateAsyncScope();
        var reason = action is AdminShopAction.Reject or AdminShopAction.Suspend ? "Policy review" : null;
        return await scope.ServiceProvider.GetRequiredService<AdminShopActionHandler>().HandleAsync(shopId, admin, action, reason, Ct);
    }

    private static async Task ActOkAsync(ServiceProvider services, Guid shopId, Guid admin, AdminShopAction action)
    {
        var result = await ActAsync(services, shopId, admin, action);
        Assert.True(result.IsSuccess, result.IsSuccess ? null : result.Error!.Code);
    }

    private static async Task<List<(Guid Applicant, Guid Shop, ShopSubmissionKind Kind, DateTimeOffset At)>> SubmissionsAsync(ServiceProvider services, Guid user)
    {
        await using var scope = services.CreateAsyncScope();
        var rows = await scope.ServiceProvider.GetRequiredService<AppDbContext>().ShopSubmissions.AsNoTracking()
            .Where(s => s.ApplicantUserId == user).OrderBy(s => s.SubmittedAt).ToListAsync(Ct);
        return [.. rows.Select(r => (r.ApplicantUserId, r.ShopId, r.Kind, r.SubmittedAt))];
    }

    private static async Task<ShopStatus> StatusAsync(ServiceProvider services, Guid shopId)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().Shops.AsNoTracking()
            .Where(s => s.Id == shopId).Select(s => s.Status).SingleAsync(Ct);
    }

    private static async Task<int> AuditCountAsync(ServiceProvider services, Guid shopId, string action)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().AuditEntries.AsNoTracking()
            .CountAsync(a => a.EntityId == shopId.ToString() && a.Action == action, Ct);
    }

    private static async Task<int> ShopCountAsync(ServiceProvider services, Guid user)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().ShopMembers.AsNoTracking().CountAsync(m => m.UserId == user, Ct);
    }

    private static async Task SwallowAsync(Func<Task> action)
    {
        try
        {
            await action();
        }
        catch (Exception)
        {
            // cleanup only; the body's own failure is the one worth reporting
        }
    }

    [Fact]
    public async Task A_new_application_is_recorded_with_the_time_the_request_ran()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(T0.AddTicks(7770)); // not a multiple of 10 ticks: PostgreSQL keeps microseconds only
        await using var services = AppServices(clock);
        var user = await NewUserAsync(services);

        var shopId = await ApplyOkAsync(services, user);

        var row = Assert.Single(await SubmissionsAsync(services, user));
        Assert.Equal(shopId, row.Shop);
        Assert.Equal(ShopSubmissionKind.Application, row.Kind);
        Assert.Equal(ShopApplicationPolicy.Normalize(clock.GetUtcNow()), row.At);
    }

    [Fact]
    public async Task A_second_application_while_one_is_pending_is_refused_and_writes_nothing()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        await ApplyOkAsync(services, user);

        var refused = await ApplyAsync(services, user);

        Assert.Equal(ShopApplicationErrors.PendingCode, refused.Error!.Code);
        Assert.Single(await SubmissionsAsync(services, user));
        Assert.Equal(1, await ShopCountAsync(services, user));
    }

    [Fact]
    public async Task The_fourth_submission_inside_24_hours_is_refused_with_the_exact_release_time()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(T0);
        await using var services = AppServices(clock);
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        for (var i = 0; i < 3; i++)
        {
            await ActOkAsync(services, await ApplyOkAsync(services, user), admin, AdminShopAction.Approve);
            clock.Advance(TimeSpan.FromHours(1));
        }

        // submissions at t0, t0+1h, t0+2h; now t0+3h: the third newest (t0) leaves the window at t0+24h
        var refused = await ApplyAsync(services, user);

        Assert.Equal(ShopApplicationErrors.LimitReachedCode, refused.Error!.Code);
        Assert.Equal(ErrorKind.TooManyRequests, refused.Error!.Kind);
        Assert.Equal(21 * 3600, refused.Error!.RetryAfterSeconds);
        Assert.Equal(3, (await SubmissionsAsync(services, user)).Count);
        Assert.Equal(3, await ShopCountAsync(services, user));
    }

    [Fact]
    public async Task A_submission_exactly_24_hours_old_no_longer_counts_but_one_microsecond_younger_still_does()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(T0);
        await using var services = AppServices(clock);
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        for (var i = 0; i < 3; i++)
        {
            await ActOkAsync(services, await ApplyOkAsync(services, user), admin, AdminShopAction.Approve);
            clock.Advance(TimeSpan.FromHours(1));
        }

        clock.SetUtcNow(T0.AddTicks(TimeSpan.TicksPerDay - 10)); // one microsecond before the first submission expires
        var early = await ApplyAsync(services, user);
        clock.SetUtcNow(T0.AddDays(1));
        var onTime = await ApplyAsync(services, user);

        Assert.Equal(ShopApplicationErrors.LimitReachedCode, early.Error!.Code);
        Assert.Equal(1, early.Error!.RetryAfterSeconds); // never earlier than permitted: rounded up
        Assert.True(onTime.IsSuccess);
    }

    [Fact]
    public async Task Resubmissions_share_the_quota_and_a_refused_one_leaves_the_shop_rejected()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(T0);
        await using var services = AppServices(clock);
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var shopId = await ApplyOkAsync(services, user); // 1
        for (var i = 0; i < 2; i++) // 2 and 3
        {
            await ActOkAsync(services, shopId, admin, AdminShopAction.Reject);
            clock.Advance(TimeSpan.FromMinutes(5));
            Assert.True((await ResubmitAsync(services, shopId, user)).IsSuccess);
        }

        await ActOkAsync(services, shopId, admin, AdminShopAction.Reject);
        var refused = await ResubmitAsync(services, shopId, user);

        Assert.Equal(ShopApplicationErrors.LimitReachedCode, refused.Error!.Code);
        Assert.Equal(ShopStatus.Rejected, await StatusAsync(services, shopId));
        Assert.Equal(3, (await SubmissionsAsync(services, user)).Count);
        Assert.Equal([ShopSubmissionKind.Application, ShopSubmissionKind.Resubmission, ShopSubmissionKind.Resubmission],
            (await SubmissionsAsync(services, user)).Select(r => r.Kind));
    }

    [Fact]
    public async Task A_resubmission_is_refused_while_another_application_is_pending()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var rejected = await ApplyOkAsync(services, user);
        await ActOkAsync(services, rejected, admin, AdminShopAction.Reject);
        await ApplyOkAsync(services, user);

        var refused = await ResubmitAsync(services, rejected, user);

        Assert.Equal(ShopApplicationErrors.PendingCode, refused.Error!.Code);
        Assert.Equal(ShopStatus.Rejected, await StatusAsync(services, rejected));
        Assert.Equal(2, (await SubmissionsAsync(services, user)).Count);
    }

    [Fact]
    public async Task A_request_that_fails_for_another_reason_consumes_no_quota()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var shopId = await ApplyOkAsync(services, user); // pending, so it cannot be resubmitted

        await Assert.ThrowsAnyAsync<Exception>(() => ResubmitAsync(services, shopId, user)); // not rejected: refused by the domain rule
        var unknown = await ResubmitAsync(services, Guid.NewGuid(), user); // not the applicant's shop
        Assert.False(unknown.IsSuccess);

        Assert.Single(await SubmissionsAsync(services, user));
        Assert.Equal(ShopStatus.PendingApproval, await StatusAsync(services, shopId));
    }

    [Fact]
    public async Task Applicants_do_not_share_limits()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var first = await NewUserAsync(services);
        var second = await NewUserAsync(services);
        await ApplyOkAsync(services, first);

        await ApplyOkAsync(services, second);

        Assert.Single(await SubmissionsAsync(services, first));
        Assert.Single(await SubmissionsAsync(services, second));
    }

    [Fact]
    public async Task An_applicant_who_is_already_over_the_limit_is_refused_and_nothing_existing_changes()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var seeded = new List<Guid>();
        await using (var scope = services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            for (var i = 0; i < 2; i++) // data from before the policy: two pending shops, no submission rows
            {
                var shop = Shop.Apply(user, $"legacy-{Guid.NewGuid():N}"[..30], new ShopProfile("Legacy", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", ""), T0);
                db.Shops.Add(shop);
                seeded.Add(shop.Id);
            }

            await db.SaveChangesAsync(Ct);
        }

        var refused = await ApplyAsync(services, user);

        Assert.Equal(ShopApplicationErrors.PendingCode, refused.Error!.Code);
        Assert.Empty(await SubmissionsAsync(services, user));
        foreach (var id in seeded)
        {
            Assert.Equal(ShopStatus.PendingApproval, await StatusAsync(services, id));
        }
    }

    [Fact]
    public async Task Reinstating_a_never_approved_shop_succeeds_without_a_submission_when_nothing_else_is_pending()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var shopId = await ApplyOkAsync(services, user);
        await ActOkAsync(services, shopId, admin, AdminShopAction.Suspend);

        await ActOkAsync(services, shopId, admin, AdminShopAction.Reinstate);

        Assert.Equal(ShopStatus.PendingApproval, await StatusAsync(services, shopId));
        Assert.Single(await SubmissionsAsync(services, user)); // only the original application
    }

    [Fact]
    public async Task Reinstating_a_never_approved_shop_is_refused_while_another_application_is_pending()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var suspended = await ApplyOkAsync(services, user);
        await ActOkAsync(services, suspended, admin, AdminShopAction.Suspend);
        var pending = await ApplyOkAsync(services, user);

        var refused = await ActAsync(services, suspended, admin, AdminShopAction.Reinstate);

        Assert.Equal(ShopApplicationErrors.ReinstateConflictCode, refused.Error!.Code);
        Assert.Equal(ShopStatus.Suspended, await StatusAsync(services, suspended));
        Assert.Equal(ShopStatus.PendingApproval, await StatusAsync(services, pending));
        Assert.Equal(0, await AuditCountAsync(services, suspended, "shop.reinstate")); // the refused change is not audited either
        Assert.Equal(2, (await SubmissionsAsync(services, user)).Count);
    }

    [Fact]
    public async Task Reinstating_a_previously_approved_shop_does_not_depend_on_pending_applications()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var approved = await ApplyOkAsync(services, user);
        await ActOkAsync(services, approved, admin, AdminShopAction.Approve);
        await ActOkAsync(services, approved, admin, AdminShopAction.Suspend);
        await ApplyOkAsync(services, user); // a pending application next to it

        await ActOkAsync(services, approved, admin, AdminShopAction.Reinstate);

        Assert.Equal(ShopStatus.Active, await StatusAsync(services, approved));
    }

    // ---- forced interleavings -------------------------------------------------------------------------------------

    private sealed class Session(AsyncServiceScope scope, int pid) : IAsyncDisposable
    {
        public int Pid { get; } = pid;

        public T Get<T>()
            where T : notnull => scope.ServiceProvider.GetRequiredService<T>();

        public ValueTask DisposeAsync() => scope.DisposeAsync();
    }

    private static async Task<Session> OpenSessionAsync(ServiceProvider services)
    {
        var scope = services.CreateAsyncScope();
        var pid = await PostgresSessions.PinSessionAsync(scope.ServiceProvider.GetRequiredService<AppDbContext>(), Ct);
        return new Session(scope, pid);
    }

    /// <summary>
    /// The waiter runs under the real 5 s lock timeout: a runner stalled for longer than that between the observation and the commit
    /// would fail a test with SQLSTATE 55P03 instead of a policy outcome (not a policy failure). The holder takes the applicant lock and runs its write; the competitor starts, is observed waiting on that lock, and only
    /// then does the holder commit. The competitor therefore re-evaluates against what the holder committed.
    /// </summary>
    private async Task<T> RaceAsync<T>(ServiceProvider services, Guid applicant, Func<Session, ShopApplicationScope, Task> holderWork, Func<Session, Task<T>> competitor)
    {
        await using var holder = await OpenSessionAsync(services);
        await using var waiter = await OpenSessionAsync(services);
        var hold = await holder.Get<ShopApplicationGate>().BeginAsync(applicant, Ct);
        Task<T>? waiting = null;
        try
        {
            await holderWork(holder, hold);
            waiting = Task.Run(() => competitor(waiter), Ct);
            await database.WaitUntilBlockedAsync(waiter.Pid, Ct, "advisory");
            Assert.False(waiting.IsCompleted);
            await hold.CommitAsync(Ct);
            return await waiting.WaitAsync(Bound, Ct);
        }
        finally
        {
            await hold.DisposeAsync(); // a failing test must not leave the competitor blocked
            if (waiting is not null)
            {
                await SwallowAsync(() => waiting.WaitAsync(Bound, Ct));
            }
        }
    }

    /// <summary>What a concurrent successful request leaves behind: a pending shop (optionally already approved) and its submission.</summary>
    private static Func<Session, ShopApplicationScope, Task> Submits(Guid applicant, bool approved = false) => async (session, scope) =>
    {
        var db = session.Get<IAppDbContext>();
        var shop = Shop.Apply(applicant, $"race-{Guid.NewGuid():N}"[..30], new ShopProfile("Race", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", ""), scope.Now);
        if (approved)
        {
            shop.Approve(scope.Now);
        }

        db.Shops.Add(shop);
        db.ShopSubmissions.Add(new ShopSubmission(applicant, shop.Id, ShopSubmissionKind.Application, scope.Now));
        await db.SaveChangesAsync(Ct);
    };

    [Fact]
    public async Task Two_simultaneous_applications_produce_one_pending_application()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);

        var loser = await RaceAsync(services, user, Submits(user),
            session => session.Get<ApplyForShopHandler>().HandleAsync(user, Profile(), Ct));

        Assert.Equal(ShopApplicationErrors.PendingCode, loser.Error!.Code);
        Assert.Equal(1, await ShopCountAsync(services, user));
        Assert.Single(await SubmissionsAsync(services, user));
    }

    [Fact]
    public async Task An_application_racing_a_resubmission_cannot_leave_two_pending_applications()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var rejected = await ApplyOkAsync(services, user);
        await ActOkAsync(services, rejected, admin, AdminShopAction.Reject);

        var loser = await RaceAsync(services, user, Submits(user),
            session => session.Get<ResubmitShopHandler>().HandleAsync(rejected, user, Ct));

        Assert.Equal(ShopApplicationErrors.PendingCode, loser.Error!.Code);
        Assert.Equal(ShopStatus.Rejected, await StatusAsync(services, rejected));
        Assert.Equal(2, (await SubmissionsAsync(services, user)).Count);
    }

    [Fact]
    public async Task Two_simultaneous_requests_cannot_both_take_the_last_quota_slot()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(T0);
        await using var services = AppServices(clock);
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        for (var i = 0; i < 2; i++)
        {
            await ActOkAsync(services, await ApplyOkAsync(services, user), admin, AdminShopAction.Approve);
            clock.Advance(TimeSpan.FromMinutes(1));
        }

        var loser = await RaceAsync(services, user, Submits(user, approved: true), // the third slot, no pending left
            session => session.Get<ApplyForShopHandler>().HandleAsync(user, Profile(), Ct));

        Assert.Equal(ShopApplicationErrors.LimitReachedCode, loser.Error!.Code);
        Assert.Equal(3, (await SubmissionsAsync(services, user)).Count);
        Assert.Equal(3, await ShopCountAsync(services, user));
    }

    [Fact]
    public async Task A_resubmission_cannot_take_the_last_quota_slot_that_a_concurrent_request_just_took()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(T0);
        await using var services = AppServices(clock);
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var rejected = await ApplyOkAsync(services, user); // 1
        await ActOkAsync(services, rejected, admin, AdminShopAction.Reject);
        clock.Advance(TimeSpan.FromMinutes(1));
        await ActOkAsync(services, await ApplyOkAsync(services, user), admin, AdminShopAction.Approve); // 2

        var loser = await RaceAsync(services, user, Submits(user, approved: true), // 3, nothing left pending
            session => session.Get<ResubmitShopHandler>().HandleAsync(rejected, user, Ct));

        Assert.Equal(ShopApplicationErrors.LimitReachedCode, loser.Error!.Code);
        Assert.Equal(ShopStatus.Rejected, await StatusAsync(services, rejected));
        Assert.Equal(3, (await SubmissionsAsync(services, user)).Count);
    }

    [Fact]
    public async Task Many_truly_parallel_applications_from_one_applicant_leave_exactly_one_pending_application()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var start = new TaskCompletionSource();

        var attempts = Enumerable.Range(0, 8).Select(_ => Task.Run(async () =>
        {
            await start.Task;
            return await ApplyAsync(services, user);
        }, Ct)).ToArray();
        start.SetResult();
        var results = await Task.WhenAll(attempts).WaitAsync(Bound, Ct);

        Assert.Equal(1, results.Count(r => r.IsSuccess));
        Assert.All(results.Where(r => !r.IsSuccess), r => Assert.Equal(ShopApplicationErrors.PendingCode, r.Error!.Code));
        Assert.Equal(1, await ShopCountAsync(services, user));
        Assert.Single(await SubmissionsAsync(services, user));
    }
    [Fact]
    public async Task A_reinstatement_racing_an_application_is_refused_and_the_shop_stays_suspended()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var suspended = await ApplyOkAsync(services, user);
        await ActOkAsync(services, suspended, admin, AdminShopAction.Suspend);

        var loser = await RaceAsync(services, user, Submits(user),
            session => session.Get<AdminShopActionHandler>().HandleAsync(suspended, admin, AdminShopAction.Reinstate, null, Ct));

        Assert.Equal(ShopApplicationErrors.ReinstateConflictCode, loser.Error!.Code);
        Assert.Equal(ShopStatus.Suspended, await StatusAsync(services, suspended));
        Assert.Equal(0, await AuditCountAsync(services, suspended, "shop.reinstate"));
        Assert.Equal(2, (await SubmissionsAsync(services, user)).Count); // the original application and the racing winner; Reinstate wrote none
    }

    [Fact]
    public async Task A_reinstatement_decides_on_the_shop_status_after_the_lock_not_before_it()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var admin = await NewUserAsync(services);
        var shop = await ApplyOkAsync(services, user); // pending when the reinstatement starts, so it looks like a no-op to a pre-lock read

        var loser = await RaceAsync(
            services,
            user,
            async (session, scope) =>
            {
                var db = session.Get<IAppDbContext>();
                var tracked = await db.Shops.Include(s => s.Members).SingleAsync(s => s.Id == shop, Ct);
                tracked.Suspend("Policy review", scope.Now); // another administrator suspends it first ...
                await Submits(user)(session, scope); // ... and the owner gets another pending application meanwhile
            },
            session => session.Get<AdminShopActionHandler>().HandleAsync(shop, admin, AdminShopAction.Reinstate, null, Ct));

        Assert.Equal(ShopApplicationErrors.ReinstateConflictCode, loser.Error!.Code);
        Assert.Equal(ShopStatus.Suspended, await StatusAsync(services, shop));
        Assert.Equal(0, await AuditCountAsync(services, shop, "shop.reinstate"));
    }
    [Fact]
    public async Task Another_applicant_is_not_blocked_by_a_held_applicant_lock()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var holderUser = await NewUserAsync(services);
        var otherUser = await NewUserAsync(services);
        await using var holder = await OpenSessionAsync(services);
        await using var hold = await holder.Get<ShopApplicationGate>().BeginAsync(holderUser, Ct);

        var result = await ApplyAsync(services, otherUser).WaitAsync(Bound, Ct);

        Assert.True(result.IsSuccess);
    }

    [Fact]
    public async Task A_lock_wait_that_times_out_is_transient_contention_and_changes_nothing()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        await using var holder = await OpenSessionAsync(services);
        await using var hold = await holder.Get<ShopApplicationGate>().BeginAsync(user, Ct);
        await using var waiter = await OpenSessionAsync(services);
        var db = waiter.Get<AppDbContext>();
        var before = (await db.Database.SqlQueryRaw<string>("SELECT current_setting('lock_timeout') AS \"Value\"").ToListAsync(Ct)).Single();

        await using (var transaction = await db.Database.BeginTransactionAsync(Ct))
        {
            var lockWithShortTimeout = new ShopApplicantLock(db) { LockTimeout = TimeSpan.FromMilliseconds(300) };
            var failure = await Assert.ThrowsAsync<PostgresException>(() => lockWithShortTimeout.LockAsync(user, Ct));

            Assert.Equal("55P03", failure.SqlState);
            Assert.Equal(DatabaseFailureKind.TransientContention, waiter.Get<IDatabaseErrorClassifier>().Classify(failure)?.Kind);
            await transaction.RollbackAsync(Ct);
        }

        var after = (await db.Database.SqlQueryRaw<string>("SELECT current_setting('lock_timeout') AS \"Value\"").ToListAsync(Ct)).Single();
        Assert.Equal(before, after); // the transaction-local timeout does not leak into the pooled connection
        Assert.Empty(await SubmissionsAsync(services, user));
    }

    [Fact]
    public async Task The_applicant_lock_requires_a_transaction_at_read_committed()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        await using var session = await OpenSessionAsync(services);
        var db = session.Get<AppDbContext>();
        var applicantLock = new ShopApplicantLock(db);

        await Assert.ThrowsAsync<InvalidOperationException>(() => applicantLock.LockAsync(user, Ct));

        await using var repeatable = await db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, Ct);
        await Assert.ThrowsAsync<InvalidOperationException>(() => applicantLock.LockAsync(user, Ct));
    }

    [Theory]
    [InlineData("INSERT INTO cicek.shp_shop_submissions (id, applicant_user_id, shop_id, kind, submitted_at) VALUES (gen_random_uuid(), @user, @shop, 'Bogus', now())", PostgresErrorCodes.CheckViolation)]
    [InlineData("INSERT INTO cicek.shp_shop_submissions (id, applicant_user_id, shop_id, kind, submitted_at) VALUES (gen_random_uuid(), gen_random_uuid(), @shop, 'Application', now())", PostgresErrorCodes.ForeignKeyViolation)]
    [InlineData("INSERT INTO cicek.shp_shop_submissions (id, applicant_user_id, shop_id, kind, submitted_at) VALUES (gen_random_uuid(), @user, gen_random_uuid(), 'Application', now())", PostgresErrorCodes.ForeignKeyViolation)]
    [InlineData("INSERT INTO cicek.shp_shop_submissions (id, applicant_user_id, shop_id, kind, submitted_at) VALUES (gen_random_uuid(), @user, @shop, 'Application', NULL)", PostgresErrorCodes.NotNullViolation)]
    public async Task The_database_rejects_invalid_submission_rows_from_any_access_path(string sql, string expectedState)
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var user = await NewUserAsync(services);
        var shop = await ApplyOkAsync(services, user);
        await using var app = new NpgsqlConnection(database.RequiredSettings.AppConnectionString());
        await app.OpenAsync(Ct);
        await using var command = app.CreateCommand();
        command.CommandText = sql;
        command.Parameters.AddWithValue("user", user);
        command.Parameters.AddWithValue("shop", shop);

        var error = await Assert.ThrowsAsync<PostgresException>(() => command.ExecuteNonQueryAsync(Ct));

        Assert.Equal(expectedState, error.SqlState);
    }
    // ---- historical backfill --------------------------------------------------------------------------------------

    [Fact]
    public async Task The_backfill_attributes_each_existing_shop_to_its_owner_once_and_never_duplicates()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices(new FakeTimeProvider(T0));
        var owner = await NewUserAsync(services);
        var alreadyRecorded = await NewUserAsync(services);
        var coOwner = await NewUserAsync(services);
        var demoOwner = await NewUserAsync(services);
        var createdAt = T0.AddDays(-30).AddTicks(30); // microsecond precision is stored
        Guid shop;
        Guid recordedShop;
        await using (var scope = services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var profile = new ShopProfile("Old", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", "");
            var oldShop = Shop.Apply(owner, $"old-{Guid.NewGuid():N}"[..30], profile, createdAt);
            var recorded = Shop.Apply(alreadyRecorded, $"rec-{Guid.NewGuid():N}"[..30], profile, createdAt);
            var twoOwners = Shop.Apply(coOwner, $"two-{Guid.NewGuid():N}"[..30], profile, createdAt);
            var demo = Shop.Apply(demoOwner, "demo-xazar-buket", profile, createdAt); // the development seeder's sample shop
            (await db.Users.SingleAsync(u => u.Id == demoOwner, Ct)).NormalizedEmail = "DEMO.FLORIST3@EXAMPLE.TEST";
            var secondOwner = (ShopMember)Activator.CreateInstance(
                typeof(ShopMember), System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic,
                null, [twoOwners.Id, owner, ShopMemberRole.Owner, createdAt], null)!; // only manual SQL could create this: ambiguous applicant
            db.Shops.AddRange(oldShop, recorded, twoOwners, demo);
            db.ShopMembers.Add(secondOwner);
            db.ShopSubmissions.Add(new ShopSubmission(alreadyRecorded, recorded.Id, ShopSubmissionKind.Application, createdAt));
            await db.SaveChangesAsync(Ct);
            (shop, recordedShop) = (oldShop.Id, recorded.Id);
        }

        var inserted = await RunMigrationBackfillAsync();
        var insertedAgain = await RunMigrationBackfillAsync();

        Assert.True(inserted >= 1);
        Assert.Equal(0, insertedAgain);
        var row = Assert.Single(await SubmissionsAsync(services, owner));
        Assert.Equal((shop, ShopSubmissionKind.Application), (row.Shop, row.Kind));
        Assert.Equal(ShopApplicationPolicy.Normalize(createdAt), row.At);
        Assert.Equal(recordedShop, Assert.Single(await SubmissionsAsync(services, alreadyRecorded)).Shop);
        Assert.Empty(await SubmissionsAsync(services, coOwner)); // two Owner members: nobody is credited
        Assert.Empty(await SubmissionsAsync(services, demoOwner)); // provisioning is not an application
    }

    private async Task<int> RunMigrationBackfillAsync()
    {
        // The migration's SQL operations are a transaction-local lock timeout (no effect outside a transaction) and the backfill;
        // only the backfill is replayed. Revisit this helper if another data statement is ever added.
        var backfill = Assert.Single(
            new AddShopSubmissions().UpOperations.OfType<SqlOperation>().Select(o => o.Sql),
            sql => sql.Contains("INSERT INTO", StringComparison.Ordinal));
        await using var owner = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await owner.OpenAsync(Ct);
        await using var command = new NpgsqlCommand(backfill, owner);
        return await command.ExecuteNonQueryAsync(Ct);
    }
}
