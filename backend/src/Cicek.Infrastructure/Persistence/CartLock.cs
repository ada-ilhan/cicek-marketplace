using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Carts;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// <c>SELECT 1 FROM crt_carts WHERE customer_id = @customer FOR NO KEY UPDATE</c> on the caller's transaction. NO KEY UPDATE (not
/// UPDATE) because inserting a cart item takes FOR KEY SHARE on the cart row for its foreign key, which must not wait for a lock
/// that only guards the cart's contents. A fresh statement reads the newest committed data (READ COMMITTED), so everything the
/// caller reads after this call is what the previous holder committed. Table and column names come from the EF model.
/// <para>The wait is bounded like every other transaction lock of the project (<see cref="TransactionLockPreamble"/>): a
/// transaction-local <c>lock_timeout</c>, so nothing leaks into the pooled connection. Expiry is SQLSTATE 55P03, classified as
/// transient contention (503 "busy"); the transaction rolls back, nothing was reserved or changed, and nothing is retried. The
/// timeout stays in force for the rest of the transaction, so the product and shop lock waits of a checkout are bounded as well.</para>
/// </summary>
internal sealed class CartLock(AppDbContext db) : ICartLock
{
    /// <summary>Well below the 30 s command timeout, which would otherwise end the wait as a cancellation (SQLSTATE 57014, an outage).</summary>
    internal static readonly TimeSpan DefaultLockTimeout = TimeSpan.FromSeconds(5);

    internal TimeSpan LockTimeout { get; init; } = DefaultLockTimeout;

    public async Task AcquireAsync(Guid customerId, CancellationToken cancellationToken)
    {
        var connection = (NpgsqlConnection)db.Database.GetDbConnection();
        var transaction = db.Database.CurrentTransaction?.GetDbTransaction() as NpgsqlTransaction
            ?? throw new InvalidOperationException("The cart lock requires an open transaction; it is held until the transaction ends.");

        await TransactionLockPreamble.EnterAsync(connection, transaction, LockTimeout, "cart", cancellationToken);

        var carts = StoreTable.Of<Cart>(db);
        var sql = $"SELECT 1 FROM {carts.Name} c WHERE c.{carts.Column(nameof(Cart.CustomerId))} = @customer FOR NO KEY UPDATE";
        await using var command = new NpgsqlCommand(sql, connection, transaction);
        command.Parameters.AddWithValue("customer", customerId);
        await command.ExecuteScalarAsync(cancellationToken);
    }
}
