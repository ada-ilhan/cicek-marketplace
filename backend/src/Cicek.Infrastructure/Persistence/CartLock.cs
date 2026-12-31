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
/// </summary>
internal sealed class CartLock(AppDbContext db) : ICartLock
{
    public async Task AcquireAsync(Guid customerId, CancellationToken cancellationToken)
    {
        var carts = StoreTable.Of<Cart>(db);
        var sql = $"SELECT 1 FROM {carts.Name} c WHERE c.{carts.Column(nameof(Cart.CustomerId))} = @customer FOR NO KEY UPDATE";

        var connection = (NpgsqlConnection)db.Database.GetDbConnection();
        var transaction = db.Database.CurrentTransaction?.GetDbTransaction() as NpgsqlTransaction
            ?? throw new InvalidOperationException("The cart lock requires an open transaction; it is held until the transaction ends.");
        await using var command = new NpgsqlCommand(sql, connection, transaction);
        command.Parameters.AddWithValue("customer", customerId);
        await command.ExecuteScalarAsync(cancellationToken);
    }
}
