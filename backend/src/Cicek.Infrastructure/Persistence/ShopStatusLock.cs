using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Shops;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Shared row lock on a shop (<c>SELECT status ... FOR SHARE</c>) taken as a fresh READ COMMITTED statement inside the caller's
/// transaction. It sees a suspension that committed before it, and a suspension (an UPDATE of the shop row) that comes later
/// waits until the caller's transaction ends, so the status that was checked is the status the write is ordered against.
/// Shared locks are compatible with each other (and with the shared lock checkouts take), so seller writes and checkouts of
/// one shop never wait for each other. Lock order: this lock is taken before any product row by seller paths; checkout takes
/// the product row first. That cannot deadlock because nothing that takes the shop row exclusively (suspension, profile
/// update) touches product rows, and a seller transaction must never UPDATE the shop row itself.
/// </summary>
internal sealed class ShopStatusLock(AppDbContext db) : IShopStatusLock
{
    /// <summary>
    /// Longest any lock wait of the seller transaction may take (it is transaction-local, so it also bounds the product and
    /// order rows the same transaction writes afterwards). The holders it can wait for are an administrator's one-row
    /// suspension and a checkout's reservation, both of which finish in milliseconds; five seconds is far above that and well
    /// below the 30 s command timeout, which would otherwise end the wait as a cancellation (SQLSTATE 57014, reported as an
    /// outage). Expiry is SQLSTATE 55P03, classified as transient contention (503 "busy", retry advised); the transaction is
    /// rolled back by its scope, nothing is written, and nothing is retried automatically.
    /// </summary>
    internal static readonly TimeSpan DefaultLockTimeout = TimeSpan.FromSeconds(5);

    internal TimeSpan LockTimeout { get; init; } = DefaultLockTimeout;

    public async Task<ShopStatus?> LockSharedAsync(Guid shopId, CancellationToken cancellationToken)
    {
        var shops = StoreTable.Of<Shop>(db);
        var sql = $"SELECT s.{shops.Column(nameof(Shop.Status))} FROM {shops.Name} s WHERE s.{shops.Column(nameof(Shop.Id))} = @id FOR SHARE OF s";

        var connection = (NpgsqlConnection)db.Database.GetDbConnection();
        var transaction = db.Database.CurrentTransaction?.GetDbTransaction() as NpgsqlTransaction
            ?? throw new InvalidOperationException("The shop status lock requires an open transaction; the lock is held until it ends.");

        // is_local = true: reverts at the end of this transaction, so no pooled connection keeps it and no global setting changes.
        // The same statement reports the isolation level: "a fresh statement sees what a suspension committed before it" holds
        // only under READ COMMITTED, so a stricter server default must fail closed instead of silently weakening the check.
        await using (var timeout = new NpgsqlCommand(
            "SELECT set_config('lock_timeout', @ms, true), current_setting('transaction_isolation')", connection, transaction))
        {
            timeout.Parameters.AddWithValue("ms", ((long)LockTimeout.TotalMilliseconds).ToString(System.Globalization.CultureInfo.InvariantCulture));
            await using var reader = await timeout.ExecuteReaderAsync(cancellationToken);
            await reader.ReadAsync(cancellationToken);
            if (!string.Equals(reader.GetString(1), "read committed", StringComparison.Ordinal))
            {
                throw new InvalidOperationException("The shop status lock requires a READ COMMITTED transaction.");
            }
        }

        await using var command = new NpgsqlCommand(sql, connection, transaction);
        command.Parameters.AddWithValue("id", shopId);
        // The status column stores the enum name (as the check constraint and ProductStock assume). An unknown value is
        // treated as an ineligible status rather than an exception, so the check fails closed.
        return await command.ExecuteScalarAsync(cancellationToken) is string text
            ? Enum.TryParse<ShopStatus>(text, out var status) ? status : (ShopStatus)(-1)
            : null;
    }
}
