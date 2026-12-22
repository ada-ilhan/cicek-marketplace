using Cicek.Application.Authorization;
using Cicek.Infrastructure.Identity;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// The single deployment sequence, shared by the DbMigrator and the PostgreSQL integration tests so that tests
/// exercise exactly what runs in production: apply migrations → sync runtime grants → seed reference roles.
/// Must run as the schema owner role (the migrator logs in as <c>cicek_migrator</c> and assumes <c>cicek_owner</c>).
/// </summary>
public sealed class DatabaseDeployment(
    AppDbContext db,
    SchemaPrivilegeSynchronizer privileges,
    RoleManager<AppRole> roleManager,
    ILogger<DatabaseDeployment> logger)
{
    /// <summary>The role that owns the schema and every object in it.</summary>
    public const string OwnerRole = "cicek_owner";

    public async Task<DeploymentResult> DeployAsync(string runtimeRole, CancellationToken cancellationToken)
    {
        await EnsureOwnerRoleAsync(cancellationToken);

        var pending = (await db.Database.GetPendingMigrationsAsync(cancellationToken)).ToList();
        logger.LogInformation("Pending migrations: {Count} {List}", pending.Count, string.Join(", ", pending));

        // PostgreSQL DDL is transactional: EF Core applies each migration in a transaction (under an advisory lock, so two
        // migrators cannot run concurrently), and a failed migration leaves nothing behind.
        await db.Database.MigrateAsync(cancellationToken);

        var grantChanges = await privileges.SyncAsync(runtimeRole, cancellationToken);
        logger.LogInformation("Runtime privileges synchronized for {Role}: {Changes} GRANT/REVOKE statement(s).", runtimeRole, grantChanges);

        var seededRoles = new List<string>();
        foreach (var role in Roles.All)
        {
            if (await roleManager.RoleExistsAsync(role))
            {
                continue;
            }

            var result = await roleManager.CreateAsync(new AppRole(role));
            if (!result.Succeeded)
            {
                throw new InvalidOperationException($"Failed to seed role {role}: {string.Join("; ", result.Errors.Select(e => e.Description))}");
            }

            seededRoles.Add(role);
        }

        return new DeploymentResult(pending, grantChanges, seededRoles);
    }

    /// <summary>Objects created by a migration belong to the role that runs it, so deployment refuses to run as anyone but the owner.</summary>
    private async Task EnsureOwnerRoleAsync(CancellationToken cancellationToken)
    {
        await db.Database.OpenConnectionAsync(cancellationToken);
        try
        {
            await using var command = new NpgsqlCommand("SELECT current_user", (NpgsqlConnection)db.Database.GetDbConnection());
            var current = (string?)await command.ExecuteScalarAsync(cancellationToken);
            if (!string.Equals(current, OwnerRole, StringComparison.Ordinal))
            {
                throw new InvalidOperationException(
                    $"Deployment must run as the schema owner role '{OwnerRole}' (connect as the migrator login and set Database:Role={OwnerRole}); the current role is '{current}'.");
            }
        }
        finally
        {
            await db.Database.CloseConnectionAsync();
        }
    }
}

public sealed record DeploymentResult(IReadOnlyList<string> AppliedMigrations, int GrantChanges, IReadOnlyList<string> SeededRoles);
