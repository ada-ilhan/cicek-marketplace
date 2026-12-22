using Cicek.Application.Abstractions.Persistence;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Cicek.Tests.Shared;

/// <summary>
/// Helpers for tests that force an exact interleaving between independent PostgreSQL sessions. A session is known to be
/// blocked by looking at <c>pg_locks</c>: the bounded polling observes a fact, it never decides an outcome.
/// </summary>
public static class PostgresSessions
{
    public static readonly TimeSpan Bound = TimeSpan.FromSeconds(15);

    /// <summary>Opens (and keeps open) the context's connection so every later statement runs in the one observable session.</summary>
    public static async Task<int> PinSessionAsync(DbContext db, CancellationToken cancellationToken)
    {
        await db.Database.OpenConnectionAsync(cancellationToken);
        return (await db.Database.SqlQueryRaw<int>("SELECT pg_backend_pid() AS \"Value\"").ToListAsync(cancellationToken)).Single();
    }

    public static Task WaitUntilBlockedAsync(this PostgresTestDatabase database, int pid, CancellationToken cancellationToken, string? lockType = null) =>
        WaitUntilBlockedAsync(database, [pid], cancellationToken, lockType);

    public static async Task WaitUntilBlockedAsync(this PostgresTestDatabase database, IReadOnlyCollection<int> pids, CancellationToken cancellationToken, string? lockType = null)
    {
        await using var observer = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await observer.OpenAsync(cancellationToken);
        var deadline = DateTime.UtcNow + Bound;
        while (DateTime.UtcNow < deadline)
        {
            await using var command = new NpgsqlCommand(
                "SELECT count(DISTINCT pid) FROM pg_catalog.pg_locks WHERE pid = ANY(@pids) AND NOT granted AND (@type::text IS NULL OR locktype = @type)", observer);
            command.Parameters.AddWithValue("pids", pids.ToArray());
            command.Parameters.AddWithValue("type", (object?)lockType ?? DBNull.Value);
            if ((long)(await command.ExecuteScalarAsync(cancellationToken))! == pids.Count)
            {
                return;
            }

            await Task.Delay(20, cancellationToken);
        }

        Assert.Fail($"Sessions {string.Join(", ", pids)} never all blocked on a lock within {Bound}.");
    }

    /// <summary>
    /// A session that locks the product row (as a competing checkout would), optionally taking <paramref name="decrement"/> units
    /// of stock, and holds the lock in an open transaction until the caller commits or rolls back.
    /// </summary>
    public static async Task<(NpgsqlConnection Connection, NpgsqlTransaction Transaction)> HoldProductLockAsync(
        this PostgresTestDatabase database, Guid productId, int decrement, CancellationToken cancellationToken)
    {
        var connection = new NpgsqlConnection(database.RequiredSettings.AppConnectionString());
        await connection.OpenAsync(cancellationToken);
        var transaction = await connection.BeginTransactionAsync(cancellationToken);
        try
        {
            await using var command = new NpgsqlCommand(
                "UPDATE cicek.cat_products SET stock_quantity = stock_quantity - @d WHERE id = @id", connection, transaction);
            command.Parameters.AddWithValue("d", decrement);
            command.Parameters.AddWithValue("id", productId);
            Assert.Equal(1, await command.ExecuteNonQueryAsync(cancellationToken));
            return (connection, transaction);
        }
        catch
        {
            await transaction.DisposeAsync();
            await connection.DisposeAsync();
            throw;
        }
    }
}

/// <summary>
/// Decorates the real stock port so a test can pause a checkout at an exact point (before or after a reservation) and
/// see which products were reserved, in which order, with which result.
/// </summary>
public sealed class GatingStock(IProductStock inner) : IProductStock
{
    public Func<Guid, Task>? BeforeReserve { get; set; }

    public Func<Guid, StockReservation, Task>? AfterReserve { get; set; }

    public List<(Guid ProductId, StockReservation Result)> Reservations { get; } = [];

    public async Task<StockReservation> TryReserveAsync(Guid productId, int quantity, decimal expectedUnitPrice, CancellationToken cancellationToken)
    {
        if (BeforeReserve is not null)
        {
            await BeforeReserve(productId);
        }

        var result = await inner.TryReserveAsync(productId, quantity, expectedUnitPrice, cancellationToken);
        Reservations.Add((productId, result));
        if (AfterReserve is not null)
        {
            await AfterReserve(productId, result);
        }

        return result;
    }

    public Task ReleaseAsync(Guid productId, int quantity, CancellationToken cancellationToken) =>
        inner.ReleaseAsync(productId, quantity, cancellationToken);
}
