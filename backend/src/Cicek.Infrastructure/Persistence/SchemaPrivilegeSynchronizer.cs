using System.Collections.Frozen;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>A privilege-synchronization precondition failed. <see cref="Code"/> is a stable, lower-case identifier.</summary>
public sealed class SchemaAccessException(string code, string message) : InvalidOperationException($"{code}: {message}")
{
    public string Code { get; } = code;
}

/// <summary>
/// Brings the runtime role's privileges on the application schema to exactly the policy below, using plain GRANT and
/// REVOKE statements (no stored code in the database, docs/postgresql-database.md). Must run as the schema owner. Every statement of one
/// synchronization runs in a single transaction, so the role never ends up half-configured, and a second run changes nothing.
/// </summary>
/// <remarks>
/// Policy: USAGE on the schema (never CREATE); SELECT on the EF Core history table; SELECT and INSERT only on the
/// append-only audit, status-history and shop-submission tables; SELECT, INSERT, UPDATE and DELETE on every other table. Nothing else.
/// </remarks>
public sealed partial class SchemaPrivilegeSynchronizer(AppDbContext db)
{
    public const string HistoryTable = "__ef_migrations_history";

    private static readonly FrozenSet<string> AppendOnlyTables = new[] { "aud_audit_entries", "ord_order_status_history", "shp_shop_submissions" }.ToFrozenSet(StringComparer.Ordinal);

    private static readonly string[] ReadWrite = ["DELETE", "INSERT", "SELECT", "UPDATE"];
    private static readonly string[] AppendOnly = ["INSERT", "SELECT"];
    private static readonly string[] ReadOnly = ["SELECT"];

    /// <summary>The privileges the runtime role holds on a table after synchronization.</summary>
    public static IReadOnlyList<string> DesiredPrivileges(string table) =>
        table == HistoryTable ? ReadOnly : AppendOnlyTables.Contains(table) ? AppendOnly : ReadWrite;

    /// <returns>Number of GRANT/REVOKE statements executed.</returns>
    public async Task<int> SyncAsync(string runtimeRole, CancellationToken cancellationToken)
    {
        if (db.Database.CurrentTransaction is not null)
        {
            throw new InvalidOperationException("Privilege synchronization manages its own transaction and must not run inside another one.");
        }

        if (string.IsNullOrWhiteSpace(runtimeRole) || !RoleName().IsMatch(runtimeRole))
        {
            throw new SchemaAccessException("schema_access.invalid_grantee", "The grantee must be a plain lower-case role name.");
        }

        await db.Database.OpenConnectionAsync(cancellationToken);
        try
        {
            var connection = (NpgsqlConnection)db.Database.GetDbConnection();
            await using var transaction = await connection.BeginTransactionAsync(cancellationToken);

            if (!await RoleExistsAsync(connection, transaction, runtimeRole, cancellationToken))
            {
                throw new SchemaAccessException("schema_access.grantee_not_found", $"Grantee {runtimeRole} does not exist.");
            }

            var changes = 0;
            changes += await SyncSchemaAsync(connection, transaction, runtimeRole, cancellationToken);
            changes += await SyncTablesAsync(connection, transaction, runtimeRole, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return changes;
        }
        finally
        {
            await db.Database.CloseConnectionAsync();
        }
    }

    private static async Task<bool> RoleExistsAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, string role, CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand("SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = @role)", connection, transaction);
        command.Parameters.AddWithValue("role", role);
        return (bool)(await command.ExecuteScalarAsync(cancellationToken))!;
    }

    private static async Task<int> SyncSchemaAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, string role, CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand(
            "SELECT pg_catalog.has_schema_privilege(@role, @schema, 'USAGE'), pg_catalog.has_schema_privilege(@role, @schema, 'CREATE')",
            connection,
            transaction);
        command.Parameters.AddWithValue("role", role);
        command.Parameters.AddWithValue("schema", AppDbContext.SchemaName);
        bool hasUsage;
        bool hasCreate;
        await using (var reader = await command.ExecuteReaderAsync(cancellationToken))
        {
            await reader.ReadAsync(cancellationToken);
            hasUsage = reader.GetBoolean(0);
            hasCreate = reader.GetBoolean(1);
        }

        var changes = 0;
        var schema = Quote(AppDbContext.SchemaName);
        if (!hasUsage)
        {
            await ExecuteAsync(connection, transaction, $"GRANT USAGE ON SCHEMA {schema} TO {Quote(role)}", cancellationToken);
            changes++;
        }

        if (hasCreate)
        {
            await ExecuteAsync(connection, transaction, $"REVOKE CREATE ON SCHEMA {schema} FROM {Quote(role)}", cancellationToken);
            changes++;
        }

        return changes;
    }

    private static async Task<int> SyncTablesAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, string role, CancellationToken cancellationToken)
    {
        var tables = await ReadTablesAsync(connection, transaction, cancellationToken);
        var current = await ReadGrantsAsync(connection, transaction, role, cancellationToken);
        var changes = 0;

        foreach (var table in tables)
        {
            var desired = DesiredPrivileges(table);
            var held = current.GetValueOrDefault(table) ?? [];
            var qualified = $"{Quote(AppDbContext.SchemaName)}.{Quote(table)}";

            foreach (var privilege in held.Where(p => !desired.Contains(p, StringComparer.Ordinal)).Order(StringComparer.Ordinal))
            {
                await ExecuteAsync(connection, transaction, $"REVOKE {AssertPrivilege(privilege)} ON TABLE {qualified} FROM {Quote(role)}", cancellationToken);
                changes++;
            }

            foreach (var privilege in desired.Where(p => !held.Contains(p)))
            {
                await ExecuteAsync(connection, transaction, $"GRANT {AssertPrivilege(privilege)} ON TABLE {qualified} TO {Quote(role)}", cancellationToken);
                changes++;
            }
        }

        return changes;
    }

    private static async Task<List<string>> ReadTablesAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand(
            """
            SELECT c.relname
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = @schema AND c.relkind IN ('r', 'p')
             ORDER BY c.relname
            """,
            connection,
            transaction);
        command.Parameters.AddWithValue("schema", AppDbContext.SchemaName);
        var tables = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            tables.Add(reader.GetString(0));
        }

        return tables;
    }

    /// <summary>Privileges granted directly to the role (not inherited from PUBLIC or other roles), by table.</summary>
    private static async Task<Dictionary<string, HashSet<string>>> ReadGrantsAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, string role, CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand(
            """
            SELECT c.relname, a.privilege_type
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
              JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
             WHERE n.nspname = @schema AND c.relkind IN ('r', 'p') AND g.rolname = @role
            """,
            connection,
            transaction);
        command.Parameters.AddWithValue("schema", AppDbContext.SchemaName);
        command.Parameters.AddWithValue("role", role);
        var grants = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var table = reader.GetString(0);
            if (!grants.TryGetValue(table, out var set))
            {
                grants[table] = set = new HashSet<string>(StringComparer.Ordinal);
            }

            set.Add(reader.GetString(1));
        }

        return grants;
    }

    private static async Task ExecuteAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, string sql, CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand(sql, connection, transaction);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    /// <summary>Privilege names are concatenated into DDL, so only plain upper-case words are accepted.</summary>
    private static string AssertPrivilege(string privilege) =>
        PrivilegeName().IsMatch(privilege) ? privilege : throw new SchemaAccessException("schema_access.invalid_privilege", "Unexpected privilege name.");

    private static string Quote(string identifier) => "\"" + identifier.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"";

    [GeneratedRegex("^[a-z_][a-z0-9_]{0,62}\\z", RegexOptions.CultureInvariant)]
    private static partial Regex RoleName();

    [GeneratedRegex("^[A-Z]+\\z", RegexOptions.CultureInvariant)]
    private static partial Regex PrivilegeName();
}
