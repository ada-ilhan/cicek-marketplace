using System.Data;
using System.Globalization;
using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Identity;
using Microsoft.EntityFrameworkCore;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Refresh sessions. Rotation and family revocation both run in a short READ COMMITTED transaction whose first statements
/// take a transaction-scoped advisory lock on the family, so they are serialised per family (across API instances, because
/// the lock lives in the database). The statements after the lock start after the wait and therefore see everything the
/// previous holder committed, which is what lets a revocation reach a successor created a moment earlier. The lock is
/// released with the transaction, whatever its outcome.
/// </summary>
internal sealed class RefreshSessionStore(AppDbContext db) : IRefreshSessionStore
{
    /// <summary>Longest a request waits for the family lock; the critical section itself takes milliseconds.</summary>
    internal static readonly TimeSpan DefaultLockTimeout = TimeSpan.FromSeconds(5);

    /// <summary>Upper bound of a whole revocation, which is deliberately not tied to the client's request.</summary>
    private static readonly TimeSpan RevocationBudget = TimeSpan.FromSeconds(15);

    internal TimeSpan LockTimeout { get; init; } = DefaultLockTimeout;

    /// <summary>Test seam: runs once the lock is held, before anything is read (lets a test hold the critical section open).</summary>
    internal Func<Task>? AfterLockAcquired { get; init; }

    public Task<RefreshSession?> FindByTokenHashAsync(string tokenHash, CancellationToken cancellationToken) =>
        db.RefreshSessions.AsNoTracking().SingleOrDefaultAsync(s => s.TokenHash == tokenHash, cancellationToken);

    public void Add(RefreshSession session) => db.RefreshSessions.Add(session);

    public async Task SaveChangesAsync(CancellationToken cancellationToken)
    {
        try
        {
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException ex)
        {
            db.ChangeTracker.Clear();
            throw new ConcurrencyConflictException("A refresh session was modified concurrently.", ex);
        }
    }

    public async Task RevokeFamilyAsync(Guid familyId, RefreshSessionRevocationReason reason, DateTimeOffset now)
    {
        using var budget = new CancellationTokenSource(RevocationBudget);
        await InFamilyLockAsync(familyId, async ct =>
        {
            // The domain rule (reason, idempotence, row version) stays in RefreshSession.Revoke.
            foreach (var member in await db.RefreshSessions.Where(s => s.FamilyId == familyId && s.RevokedAt == null).ToListAsync(ct))
            {
                member.Revoke(reason, now);
            }

            return true;
        }, budget.Token);
    }

    public Task<RefreshRotation> RotateAsync(
        Guid familyId,
        string presentedTokenHash,
        string newTokenHash,
        DateTimeOffset now,
        TimeSpan tokenLifetime,
        Portal expectedPortal,
        CancellationToken cancellationToken) =>
        InFamilyLockAsync(familyId, async ct =>
        {
            // Decide on a fresh read taken after the lock was granted, never on what was read before waiting.
            var current = await db.RefreshSessions.SingleOrDefaultAsync(s => s.TokenHash == presentedTokenHash && s.FamilyId == familyId, ct);
            if (current is null)
            {
                return new RefreshRotation(RefreshRotationOutcome.Invalid, null);
            }

            // The portal is part of the decision on the fresh row: a legacy row (no portal) or a row of another portal never
            // rotates, whatever the earlier unlocked read said. Nothing is written for it.
            if (!current.IsFor(expectedPortal))
            {
                return new RefreshRotation(RefreshRotationOutcome.Invalid, null);
            }

            switch (current.GetState(now))
            {
                case RefreshSessionState.Active:
                    var successor = current.Rotate(newTokenHash, now, tokenLifetime);
                    db.RefreshSessions.Add(successor);
                    return new RefreshRotation(RefreshRotationOutcome.Rotated, successor);
                case RefreshSessionState.AlreadyRotated:
                    return new RefreshRotation(RefreshRotationOutcome.Superseded, null);
                default:
                    return new RefreshRotation(RefreshRotationOutcome.Invalid, null);
            }
        }, cancellationToken);

    /// <summary>
    /// Runs <paramref name="work"/> and commits, holding the family lock from before the first read until the commit.
    /// Anything thrown rolls back (and releases the lock); nothing is committed unless the work and the save both succeeded.
    /// </summary>
    private async Task<T> InFamilyLockAsync<T>(Guid familyId, Func<CancellationToken, Task<T>> work, CancellationToken cancellationToken)
    {
        if (db.Database.CurrentTransaction is not null)
        {
            // Joining an outer transaction would hold the family lock until that one ends and change what "serialised" means.
            throw new InvalidOperationException("A refresh family operation cannot run inside another transaction.");
        }

        try
        {
            // The isolation level is explicit: a snapshot taken before the lock wait (REPEATABLE READ and above) would miss
            // what the previous holder committed, which is exactly the race this lock exists to close.
            await using var transaction = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken);
            var timeout = ((long)LockTimeout.TotalMilliseconds).ToString(CultureInfo.InvariantCulture);
            await db.Database.ExecuteSqlAsync($"SELECT set_config('lock_timeout', {timeout}, true)", cancellationToken);

            // Its own statement, so the statements below take their snapshots after the wait. The key is derived in SQL from
            // the family id with a namespace prefix; a hash collision would only make two families wait for each other.
            await db.Database.ExecuteSqlAsync($"SELECT pg_advisory_xact_lock(hashtextextended('refresh_family:' || {familyId}::text, 0))", cancellationToken);
            // Everything read before the lock may be stale, so nothing tracked is kept (callers must not have staged work here).
            db.ChangeTracker.Clear();
            if (AfterLockAcquired is not null)
            {
                await AfterLockAcquired();
            }

            var result = await work(cancellationToken);

            // Once the decision is made it is written and committed without the caller's token: a client that disconnects now must not
            // leave the outcome ambiguous (a rotation applied but never delivered). The command timeout still bounds it.
            await db.SaveChangesAsync(CancellationToken.None);
            await transaction.CommitAsync(CancellationToken.None);
            return result;
        }
        catch (DbUpdateConcurrencyException ex)
        {
            db.ChangeTracker.Clear();
            throw new ConcurrencyConflictException("A refresh session was modified concurrently.", ex);
        }
        catch
        {
            db.ChangeTracker.Clear();
            throw;
        }
    }
}
