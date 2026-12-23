using System.Globalization;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// What every transaction-scoped lock of a use case does before it waits: bound the wait with a transaction-local
/// <c>lock_timeout</c> (is_local = true, so it reverts at commit or rollback and no pooled connection keeps it) and verify that
/// the transaction is READ COMMITTED. "A fresh statement sees what a holder committed before it" holds only under READ
/// COMMITTED, so a stricter server default must fail closed instead of silently weakening the check. One statement does both.
/// Expiry of the timeout is SQLSTATE 55P03, classified as transient contention (503 "busy"); nothing is retried.
/// </summary>
internal static class TransactionLockPreamble
{
    public static async Task EnterAsync(
        NpgsqlConnection connection, NpgsqlTransaction transaction, TimeSpan lockTimeout, string lockName, CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand(
            "SELECT set_config('lock_timeout', @ms, true), current_setting('transaction_isolation')", connection, transaction);
        command.Parameters.AddWithValue("ms", ((long)lockTimeout.TotalMilliseconds).ToString(CultureInfo.InvariantCulture));
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        await reader.ReadAsync(cancellationToken);
        if (!string.Equals(reader.GetString(1), "read committed", StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"The {lockName} lock requires a READ COMMITTED transaction.");
        }
    }
}
