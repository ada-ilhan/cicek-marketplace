using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Catalog;
using Cicek.Domain.Shops;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;
using Microsoft.EntityFrameworkCore.Storage;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Conditional single-statement stock updates (ADR-0012). The reservation is
/// <c>UPDATE cat_products SET stock_quantity = stock_quantity - @q, row_version = row_version + 1
/// WHERE id = @id AND status = 'Active' AND price_amount = @price AND stock_quantity &gt;= @q
/// AND EXISTS (active shop)</c>.
/// PostgreSQL locks the row for the statement; under READ COMMITTED a concurrent request waits, then re-evaluates the WHERE
/// clause against the committed row (EvalPlanQual), so stock can never go below zero (also guarded by ck_cat_products_stock). Including the price and the
/// shop status closes the window between quoting the order and reserving stock: a price edit or a closed shop in
/// that window makes the reservation fail instead of selling at a stale price. Runs inside the caller's transaction.
/// <para>EvalPlanQual re-checks only the product row after a lock wait; the shop subquery keeps the statement's snapshot. So a
/// successful reservation is followed by a fresh statement that locks the shop row <c>FOR SHARE</c> while it is still active:
/// a suspension that committed meanwhile is seen (reservation refused, the caller rolls everything back), and a suspension that
/// is still to come waits for this transaction, i.e. the order is ordered before it. Shop locks are shared, so checkouts do not
/// wait for each other, and product locks are taken in product-id order by the callers.</para>
/// </summary>
internal sealed class ProductStock(AppDbContext db) : IProductStock
{
    public async Task<StockReservation> TryReserveAsync(Guid productId, int quantity, decimal expectedUnitPrice, CancellationToken cancellationToken)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(quantity);
        var updated = await db.Products
            .Where(p => p.Id == productId
                && p.Status == ProductStatus.Active
                && p.PriceAmount == expectedUnitPrice
                && p.StockQuantity >= quantity
                && db.Shops.Any(s => s.Id == p.ShopId && s.Status == ShopStatus.Active))
            .ExecuteUpdateAsync(
                set => set
                    .SetProperty(p => p.StockQuantity, p => p.StockQuantity - quantity)
                    .SetProperty(p => EF.Property<long>(p, AppDbContext.RowVersionProperty), p => EF.Property<long>(p, AppDbContext.RowVersionProperty) + 1),
                cancellationToken);
        if (updated == 1)
        {
            return await LockActiveShopAsync(productId, cancellationToken) ? StockReservation.Reserved : StockReservation.Unavailable;
        }

        // Nothing was updated: find out why, so the customer gets an accurate message. The diagnosis read is not
        // part of the atomic decision above; it only classifies the failure.
        var state = await (
                from p in db.Products.AsNoTracking()
                join s in db.Shops.AsNoTracking() on p.ShopId equals s.Id
                where p.Id == productId
                select new { p.Status, p.PriceAmount, p.StockQuantity, ShopStatus = s.Status })
            .SingleOrDefaultAsync(cancellationToken);

        return state switch
        {
            null => StockReservation.Unavailable,
            { Status: not ProductStatus.Active } or { ShopStatus: not ShopStatus.Active } => StockReservation.Unavailable,
            _ when state.PriceAmount != expectedUnitPrice => StockReservation.PriceChanged,
            _ => StockReservation.InsufficientStock,
        };
    }

    /// <summary>
    /// Takes a shared row lock on the product's shop if it is active (a new statement, hence a fresh snapshot in READ COMMITTED).
    /// Table and column names come from the EF model, so the statement follows the mapping.
    /// Lock order is product row, then shop row; shop suspension updates only the shop row, so no cycle is possible.
    /// </summary>
    private async Task<bool> LockActiveShopAsync(Guid productId, CancellationToken cancellationToken)
    {
        var shops = Table<Shop>();
        var products = Table<Product>();
        var sql =
            $"SELECT 1 FROM {shops.Name} s WHERE s.{shops.Column(nameof(Shop.Status))} = @status " +
            $"AND s.{shops.Column(nameof(Shop.Id))} = (SELECT p.{products.Column(nameof(Product.ShopId))} FROM {products.Name} p WHERE p.{products.Column(nameof(Product.Id))} = @product) " +
            "FOR SHARE OF s";

        var connection = (NpgsqlConnection)db.Database.GetDbConnection();
        var transaction = db.Database.CurrentTransaction?.GetDbTransaction() as NpgsqlTransaction
            ?? throw new InvalidOperationException("Stock reservation requires an open transaction; the shop lock is held until it ends.");
        await using var command = new NpgsqlCommand(sql, connection, transaction);
        command.Parameters.AddWithValue("status", ShopStatus.Active.ToString());
        command.Parameters.AddWithValue("product", productId);
        return await command.ExecuteScalarAsync(cancellationToken) is not null;
    }

    private (string Name, Func<string, string> Column) Table<TEntity>()
    {
        var entityType = db.Model.FindEntityType(typeof(TEntity))!;
        var store = StoreObjectIdentifier.Table(entityType.GetTableName()!, entityType.GetSchema());
        return (
            $"\"{store.Schema}\".\"{store.Name}\"",
            property => $"\"{entityType.FindProperty(property)!.GetColumnName(store)}\"");
    }

    public async Task ReleaseAsync(Guid productId, int quantity, CancellationToken cancellationToken)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(quantity);
        await db.Products
            .Where(p => p.Id == productId)
            .ExecuteUpdateAsync(
                set => set
                    .SetProperty(p => p.StockQuantity, p => p.StockQuantity + quantity)
                    .SetProperty(p => EF.Property<long>(p, AppDbContext.RowVersionProperty), p => EF.Property<long>(p, AppDbContext.RowVersionProperty) + 1),
                cancellationToken);
    }
}
