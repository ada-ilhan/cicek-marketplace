using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Identity;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>Constraint, transaction, concurrency and type behaviour as the least-privilege runtime user.</summary>
[Collection(PostgresCollection.Name)]
public sealed class PostgresPersistenceTests(PostgresTestDatabase database)
{
    // PostgreSQL stores timestamps with microsecond precision, so the fixture value has exactly microsecond resolution.
    private static readonly DateTimeOffset Now = new DateTimeOffset(2026, 10, 13, 9, 30, 15, 123, TimeSpan.Zero).AddTicks(4560);

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private ServiceProvider AppServices() => PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration());

    private static string RandomHash() => Convert.ToHexStringLower(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));

    private static async Task<Guid> CreateUserAsync(AppDbContext db)
    {
        var user = new AppUser
        {
            UserName = $"{Guid.NewGuid():N}@example.com",
            NormalizedUserName = $"{Guid.NewGuid():N}@EXAMPLE.COM",
            Email = "persist@example.com",
            CreatedAt = Now,
        };
        db.Users.Add(user);
        await db.SaveChangesAsync(Ct);
        return user.Id;
    }

    [Fact]
    public async Task Unique_constraint_violation_is_classified()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var userId = await CreateUserAsync(db);
        var hash = RandomHash();

        db.RefreshSessions.Add(RefreshSession.StartFamily(userId, Portal.Customer, hash, Now, TimeSpan.FromDays(1), TimeSpan.FromDays(2)));
        await db.SaveChangesAsync(Ct);
        db.RefreshSessions.Add(RefreshSession.StartFamily(userId, Portal.Customer, hash, Now, TimeSpan.FromDays(1), TimeSpan.FromDays(2)));
        var exception = await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync(Ct));

        var failure = scope.ServiceProvider.GetRequiredService<IDatabaseErrorClassifier>().Classify(exception);
        Assert.Equal(DatabaseFailureKind.UniqueViolation, failure?.Kind);
        Assert.Equal("23505", failure?.ProviderCode);
    }

    [Fact]
    public async Task Foreign_key_violation_is_classified()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        db.RefreshSessions.Add(RefreshSession.StartFamily(Guid.NewGuid(), Portal.Customer, RandomHash(), Now, TimeSpan.FromDays(1), TimeSpan.FromDays(2)));
        var exception = await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync(Ct));

        var failure = scope.ServiceProvider.GetRequiredService<IDatabaseErrorClassifier>().Classify(exception);
        Assert.Equal(DatabaseFailureKind.ReferenceViolation, failure?.Kind);
        Assert.Equal("23503", failure?.ProviderCode);
    }

    [Fact]
    public async Task Rolled_back_transaction_leaves_no_rows()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        Guid userId;
        await using (var scope = services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            await using var transaction = await db.Database.BeginTransactionAsync(Ct);
            userId = await CreateUserAsync(db);
            Assert.True(await db.Users.AnyAsync(u => u.Id == userId, Ct));
            await transaction.RollbackAsync(Ct);
        }

        await using var verify = services.CreateAsyncScope();
        Assert.False(await verify.ServiceProvider.GetRequiredService<AppDbContext>().Users.AnyAsync(u => u.Id == userId, Ct));
    }

    [Fact]
    public async Task Concurrent_rotation_of_the_same_token_lets_only_one_request_win()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var hash = RandomHash();
        await using (var setup = services.CreateAsyncScope())
        {
            var db = setup.ServiceProvider.GetRequiredService<AppDbContext>();
            var userId = await CreateUserAsync(db);
            db.RefreshSessions.Add(RefreshSession.StartFamily(userId, Portal.Customer, hash, Now, TimeSpan.FromDays(1), TimeSpan.FromDays(2)));
            await db.SaveChangesAsync(Ct);
        }

        await using var scopeA = services.CreateAsyncScope();
        await using var scopeB = services.CreateAsyncScope();
        var dbA = scopeA.ServiceProvider.GetRequiredService<AppDbContext>();
        var dbB = scopeB.ServiceProvider.GetRequiredService<AppDbContext>();

        // The optimistic row-version token is the second line of defence behind the per-family lock (which the store takes):
        // two writers that both read the same version cannot both commit, whatever path they use.
        var sessionA = await dbA.RefreshSessions.SingleAsync(s => s.TokenHash == hash, Ct);
        var sessionB = await dbB.RefreshSessions.SingleAsync(s => s.TokenHash == hash, Ct);
        dbA.RefreshSessions.Add(sessionA.Rotate(RandomHash(), Now.AddMinutes(1), TimeSpan.FromDays(1)));
        dbB.RefreshSessions.Add(sessionB.Rotate(RandomHash(), Now.AddMinutes(1), TimeSpan.FromDays(1)));

        await dbA.SaveChangesAsync(Ct);
        await Assert.ThrowsAsync<DbUpdateConcurrencyException>(() => dbB.SaveChangesAsync(Ct));
        await using var verify = services.CreateAsyncScope();
        var family = await verify.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions
            .Where(s => s.FamilyId == sessionA.FamilyId).ToListAsync(Ct);
        Assert.Equal(2, family.Count); // original + exactly one successor
    }

    [Fact]
    public async Task Timestamps_round_trip_as_UTC_with_microsecond_precision()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        Guid sessionId;
        await using (var scope = services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var userId = await CreateUserAsync(db);
            var session = RefreshSession.StartFamily(userId, Portal.Customer, RandomHash(), Now, TimeSpan.FromDays(1), TimeSpan.FromDays(2));
            db.RefreshSessions.Add(session);
            await db.SaveChangesAsync(Ct);
            sessionId = session.Id;
        }

        await using var verify = services.CreateAsyncScope();
        var loaded = await verify.ServiceProvider.GetRequiredService<AppDbContext>().RefreshSessions.AsNoTracking()
            .SingleAsync(s => s.Id == sessionId, Ct);
        Assert.Equal(Now, loaded.CreatedAt);
        Assert.Equal(TimeSpan.Zero, loaded.CreatedAt.Offset);
    }

    [Fact]
    public async Task Sub_microsecond_ticks_are_truncated_never_rounded_up()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var withTicks = Now.AddTicks(7); // 0.7 µs beyond a whole microsecond
        var user = new AppUser { UserName = $"{Guid.NewGuid():N}", Email = "ticks@example.com", CreatedAt = withTicks };
        db.Users.Add(user);
        await db.SaveChangesAsync(Ct);

        db.ChangeTracker.Clear();
        var loaded = (await db.Users.AsNoTracking().SingleAsync(u => u.Id == user.Id, Ct)).CreatedAt;
        Assert.InRange((withTicks - loaded).Ticks, 0, 9); // within one microsecond, never later than the original
    }

    [Fact]
    public async Task Offsets_other_than_UTC_are_rejected_by_the_provider_instead_of_being_stored_ambiguously()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        db.Users.Add(new AppUser { UserName = $"{Guid.NewGuid():N}", Email = "offset@example.com", CreatedAt = Now.ToOffset(TimeSpan.FromHours(4)) });

        var failure = await Assert.ThrowsAnyAsync<Exception>(() => db.SaveChangesAsync(Ct));

        // The provider refuses the value by itself (before any statement runs): the cause names the unsupported offset.
        var chain = new List<Exception>();
        for (var e = failure; e is not null; e = e.InnerException)
        {
            chain.Add(e);
        }

        Assert.Contains(chain, e => e is ArgumentException && e.Message.Contains("only offset 0 (UTC) is supported", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Turkish_characters_are_stored_without_loss()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        const string email = "çiçekçi.ğüşıöİ@örnek.com.tr";
        var user = new AppUser { UserName = $"{Guid.NewGuid():N}", Email = email, CreatedAt = Now };
        db.Users.Add(user);
        await db.SaveChangesAsync(Ct);

        db.ChangeTracker.Clear();
        Assert.Equal(email, (await db.Users.AsNoTracking().SingleAsync(u => u.Id == user.Id, Ct)).Email);
    }

    [Fact]
    public async Task Azerbaijani_characters_are_stored_without_loss()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        const string email = "əhməd.şəkərçi.ğüöıİ@nümunə.az";
        var user = new AppUser { UserName = $"{Guid.NewGuid():N}", Email = email, CreatedAt = Now };
        db.Users.Add(user);
        await db.SaveChangesAsync(Ct);

        db.ChangeTracker.Clear();
        Assert.Equal(email, (await db.Users.AsNoTracking().SingleAsync(u => u.Id == user.Id, Ct)).Email);
    }

    [Fact]
    public async Task Text_comparison_is_binary_and_case_sensitive_independent_of_the_server_locale()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var marker = Guid.NewGuid().ToString("N");
        db.Users.AddRange(
            new AppUser { UserName = $"{marker}-b", Email = "b@example.com", CreatedAt = Now },
            new AppUser { UserName = $"{marker}-B", Email = "b2@example.com", CreatedAt = Now },
            new AppUser { UserName = $"{marker}-a", Email = "a@example.com", CreatedAt = Now });
        await db.SaveChangesAsync(Ct);

        var ordered = await db.Users.AsNoTracking().Where(u => u.UserName!.StartsWith(marker)).OrderBy(u => u.UserName).Select(u => u.UserName).ToListAsync(Ct);

        // Code point order: upper-case before lower-case ("B" < "a" < "b"), the same ordering the application has always relied on (binary, locale-independent).
        Assert.Equal([$"{marker}-B", $"{marker}-a", $"{marker}-b"], ordered);
        Assert.Equal(1, await db.Users.CountAsync(u => u.UserName == $"{marker}-b", Ct));
    }

    [Fact]
    public async Task Empty_string_and_null_are_distinct_values()
    {
        // Oracle stored "" as NULL; PostgreSQL keeps them apart. The domain normalizes blank optional text to null
        // (Guard.OptionalText), so application data never relies on either behaviour; the database itself must not conflate them.
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var empty = new AppUser { UserName = $"{Guid.NewGuid():N}", Email = "empty@example.com", PhoneNumber = string.Empty, CreatedAt = Now };
        var missing = new AppUser { UserName = $"{Guid.NewGuid():N}", Email = "missing@example.com", PhoneNumber = null, CreatedAt = Now };
        db.Users.AddRange(empty, missing);
        await db.SaveChangesAsync(Ct);

        db.ChangeTracker.Clear();
        Assert.Equal(string.Empty, (await db.Users.AsNoTracking().SingleAsync(u => u.Id == empty.Id, Ct)).PhoneNumber);
        Assert.Null((await db.Users.AsNoTracking().SingleAsync(u => u.Id == missing.Id, Ct)).PhoneNumber);
    }

    [Fact]
    public async Task Identity_registration_and_login_work_as_the_runtime_user()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var accounts = scope.ServiceProvider.GetRequiredService<IUserAccounts>();
        var email = $"login.{Guid.NewGuid():N}@example.com";

        var created = await accounts.CreateCustomerAsync(email, "correct-horse-battery", Ct);
        var duplicate = await accounts.CreateCustomerAsync(email.ToUpperInvariant(), "correct-horse-battery", Ct);
        var verified = await accounts.VerifyCredentialsAsync(email, "correct-horse-battery", Ct);
        var wrong = await accounts.VerifyCredentialsAsync(email, "wrong-password-1", Ct);

        Assert.True(created.IsSuccess);
        Assert.Equal("auth.email_taken", duplicate.Error?.Code);
        Assert.True(verified.IsSuccess);
        Assert.Equal(["Customer"], verified.Value.Roles);
        Assert.Equal("auth.invalid_credentials", wrong.Error?.Code);
    }

    [Fact]
    public async Task Repeated_failed_logins_lock_the_account()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        await using var scope = services.CreateAsyncScope();
        var accounts = scope.ServiceProvider.GetRequiredService<IUserAccounts>();
        var email = $"lockout.{Guid.NewGuid():N}@example.com";
        await accounts.CreateCustomerAsync(email, "correct-horse-battery", Ct);

        for (var i = 0; i < 5; i++)
        {
            await accounts.VerifyCredentialsAsync(email, "wrong-password-1", Ct);
        }

        var correctAfterLockout = await accounts.VerifyCredentialsAsync(email, "correct-horse-battery", Ct);
        Assert.Equal("auth.invalid_credentials", correctAfterLockout.Error?.Code);
    }
}
