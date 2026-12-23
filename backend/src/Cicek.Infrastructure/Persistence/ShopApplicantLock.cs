using Cicek.Application.Abstractions.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Transaction-scoped advisory lock keyed by the applicant's user id, in its own namespace (<c>shop_application:</c>, apart
/// from <c>shop_media:</c> and <c>refresh_family:</c>; a 64-bit hash collision could only make two unrelated transactions wait
/// for each other, never change an outcome). It is taken first in a transaction, released automatically at commit or rollback,
/// and the wait is bounded by the transaction-local <c>lock_timeout</c> (SQLSTATE 55P03, transient contention, 503 "busy"). It
/// serialises only the code paths that take it; it is not a database-wide invariant against writers that do not.
/// </summary>
internal sealed class ShopApplicantLock(AppDbContext db) : IShopApplicantLock
{
    /// <summary>Well below the 30 s command timeout, which would otherwise end the wait as a cancellation (SQLSTATE 57014, an outage).</summary>
    internal static readonly TimeSpan DefaultLockTimeout = TimeSpan.FromSeconds(5);

    internal TimeSpan LockTimeout { get; init; } = DefaultLockTimeout;

    public async Task LockAsync(Guid applicantUserId, CancellationToken cancellationToken)
    {
        var connection = (NpgsqlConnection)db.Database.GetDbConnection();
        var transaction = db.Database.CurrentTransaction?.GetDbTransaction() as NpgsqlTransaction
            ?? throw new InvalidOperationException("The shop applicant lock requires an open transaction; the lock is held until it ends.");

        await TransactionLockPreamble.EnterAsync(connection, transaction, LockTimeout, "shop applicant", cancellationToken);

        await using var command = new NpgsqlCommand(
            "SELECT pg_advisory_xact_lock(hashtextextended('shop_application:' || @id::text, 0))", connection, transaction);
        command.Parameters.AddWithValue("id", applicantUserId);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }
}
