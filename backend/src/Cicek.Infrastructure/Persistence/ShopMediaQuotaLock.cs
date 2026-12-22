using Cicek.Application.Abstractions.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Transaction-scoped advisory lock keyed by the shop id (namespace-prefixed, so it cannot collide with other advisory lock
/// users such as the refresh-family lock; a hash collision would only make two shops wait for each other). It is released
/// automatically at commit or rollback. The wait is bounded by the transaction-local <c>lock_timeout</c> that
/// <see cref="ShopStatusLock"/> set when the seller transaction began (SQLSTATE 55P03, transient contention).
/// </summary>
internal sealed class ShopMediaQuotaLock(AppDbContext db) : IShopMediaQuotaLock
{
    public async Task LockAsync(Guid shopId, CancellationToken cancellationToken)
    {
        var connection = (NpgsqlConnection)db.Database.GetDbConnection();
        var transaction = db.Database.CurrentTransaction?.GetDbTransaction() as NpgsqlTransaction
            ?? throw new InvalidOperationException("The media quota lock requires an open transaction; the lock is held until it ends.");
        await using var command = new NpgsqlCommand(
            "SELECT pg_advisory_xact_lock(hashtextextended('shop_media:' || @id::text, 0))", connection, transaction);
        command.Parameters.AddWithValue("id", shopId);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }
}
