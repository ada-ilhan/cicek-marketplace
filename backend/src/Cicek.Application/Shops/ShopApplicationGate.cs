using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Shops;
using Cicek.SharedKernel.Results;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;

namespace Cicek.Application.Shops;

/// <summary>Errors of the shop application policy. The messages are generic: no counts, times or other users' data.</summary>
public static class ShopApplicationErrors
{
    public const string PendingCode = "shop.application_pending";
    public const string LimitReachedCode = "shop.application_limit_reached";
    public const string ReinstateConflictCode = "shop.reinstate_pending_conflict";

    public static readonly Error Pending = Error.Conflict(PendingCode, "You already have a shop application waiting for approval.");

    public static readonly Error ReinstateConflict = Error.Conflict(
        ReinstateConflictCode, "The shop's owner already has another application waiting for approval.");

    public static Error LimitReached(int retryAfterSeconds) =>
        Error.TooManyRequests(LimitReachedCode, "Too many shop applications were submitted recently. Please try again later.", retryAfterSeconds);

    public static Result ToResult(ShopApplicationDecision decision) => decision.Verdict switch
    {
        ShopApplicationVerdict.Allowed => Result.Success(),
        ShopApplicationVerdict.PendingApplicationExists => Pending,
        _ => LimitReached(decision.RetryAfterSeconds),
    };
}

/// <summary>
/// The per-applicant serialisation point of the application policy. <see cref="BeginAsync"/> opens the transaction, takes the
/// applicant lock (the first lock of the transaction) and only then reads the clock, so a request that waited behind another one
/// evaluates the policy at the time it actually runs, against what the earlier request committed. The checks below must run
/// after it, inside the returned scope, and the caller writes, saves and commits the scope.
/// </summary>
public sealed class ShopApplicationGate(IAppDbContext db, IShopApplicantLock applicantLock, TimeProvider time)
{
    public async Task<ShopApplicationScope> BeginAsync(Guid applicantUserId, CancellationToken cancellationToken)
    {
        // The infrastructure lock verifies the isolation level (READ COMMITTED) and bounds the wait.
        var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        try
        {
            await applicantLock.LockAsync(applicantUserId, cancellationToken);

            // Nothing tracked before the lock may be trusted: a request that waited must see committed state, not its own cache.
            db.ChangeTracker.Clear();
            return new ShopApplicationScope(transaction, applicantUserId, ShopApplicationPolicy.Normalize(time.GetUtcNow()));
        }
        catch
        {
            await transaction.DisposeAsync();
            throw;
        }
    }

    /// <summary>Pending-application and rolling-quota checks (new application or resubmission).</summary>
    public async Task<Result> CheckAsync(ShopApplicationScope scope, CancellationToken cancellationToken)
    {
        var pending = await CountPendingAsync(scope.ApplicantUserId, cancellationToken);
        var windowStart = ShopApplicationPolicy.WindowStart(scope.Now);
        var recent = await db.ShopSubmissions.AsNoTracking()
            .Where(s => s.ApplicantUserId == scope.ApplicantUserId && s.SubmittedAt > windowStart)
            .OrderByDescending(s => s.SubmittedAt)
            .Take(ShopApplicationPolicy.MaxSubmissionsInWindow)
            .Select(s => s.SubmittedAt)
            .ToListAsync(cancellationToken);
        return ShopApplicationErrors.ToResult(ShopApplicationPolicy.Evaluate(pending, recent, scope.Now));
    }

    /// <summary>Only the pending-application check: administrator reinstatement is not a submission and consumes no quota.</summary>
    public async Task<Result> CheckPendingAsync(Guid applicantUserId, CancellationToken cancellationToken) =>
        await CountPendingAsync(applicantUserId, cancellationToken) >= ShopApplicationPolicy.MaxPendingApplications
            ? ShopApplicationErrors.ReinstateConflict
            : Result.Success();

    /// <summary>
    /// The owner of a suspended shop that was never approved: reinstating it makes it a pending application again. Null for any
    /// other shop (those paths do not touch the pending count). A plain read, not a lock; the caller re-checks under the lock.
    /// </summary>
    public async Task<Guid?> FindOwnerOfNeverApprovedSuspendedShopAsync(Guid shopId, CancellationToken cancellationToken) =>
        await (from s in db.Shops.AsNoTracking()
               join m in db.ShopMembers.AsNoTracking() on s.Id equals m.ShopId
               where s.Id == shopId && s.Status == ShopStatus.Suspended && s.ApprovedAt == null && m.Role == ShopMemberRole.Owner
               select (Guid?)m.UserId)
            .FirstOrDefaultAsync(cancellationToken);

    private Task<int> CountPendingAsync(Guid applicantUserId, CancellationToken cancellationToken) =>
        (from m in db.ShopMembers.AsNoTracking()
         join s in db.Shops.AsNoTracking() on m.ShopId equals s.Id
         where m.UserId == applicantUserId && m.Role == ShopMemberRole.Owner && s.Status == ShopStatus.PendingApproval
         select s.Id)
        .CountAsync(cancellationToken);
}

/// <summary>
/// The transaction of one application-policy operation, opened by <see cref="ShopApplicationGate.BeginAsync"/>. <see cref="Now"/>
/// is the single time used both to evaluate the policy and to record the submission. Disposing without committing rolls back.
/// </summary>
public sealed class ShopApplicationScope(IDbContextTransaction transaction, Guid applicantUserId, DateTimeOffset now) : IAsyncDisposable
{
    public Guid ApplicantUserId { get; } = applicantUserId;

    public DateTimeOffset Now { get; } = now;

    public Task CommitAsync(CancellationToken cancellationToken) => transaction.CommitAsync(cancellationToken);

    public ValueTask DisposeAsync() => transaction.DisposeAsync();
}
