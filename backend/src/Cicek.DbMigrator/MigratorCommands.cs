using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Auth;
using Cicek.Application.Authorization;
using Cicek.Domain.Auditing;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Cicek.DbMigrator;

internal sealed class MigratorCommands(
    AppDbContext db,
    DatabaseDeployment deployment,
    DemoDataSeeder demoSeeder,
    UserManager<AppUser> userManager,
    IOptions<DatabaseOptions> databaseOptions,
    IOptions<MigratorOptions> migratorOptions,
    IDatabaseErrorClassifier errorClassifier,
    TimeProvider timeProvider,
    ILogger<MigratorCommands> logger)
{
    /// <summary>Exit code when the address already belongs to an account that create-admin must not touch.</summary>
    public const int ExistingAccountExitCode = 3;

    public const string AdminProvisionedAction = "admin.provisioned";

    public async Task<int> MigrateAsync(CancellationToken cancellationToken)
    {
        if (!EnsureOwnerConnection())
        {
            return 1;
        }

        logger.LogInformation("Target {Endpoint} as {User} (role {Role}).", databaseOptions.Value.Endpoint, databaseOptions.Value.Username, databaseOptions.Value.Role);
        var result = await deployment.DeployAsync(migratorOptions.Value.RuntimeRole, cancellationToken);
        logger.LogInformation(
            "Migration complete: {Migrations} migration(s) applied, {Grants} grant change(s), roles seeded: {Roles}.",
            result.AppliedMigrations.Count,
            result.GrantChanges,
            result.SeededRoles.Count == 0 ? "none" : string.Join(", ", result.SeededRoles));
        return 0;
    }

    public async Task<int> SeedDemoAsync(string environmentName, CancellationToken cancellationToken)
    {
        if (!EnsureOwnerConnection())
        {
            return 1;
        }

        if (Environment.GetEnvironmentVariable(DemoDataSeeder.AllowVariable) != "true" || string.Equals(environmentName, "Production", StringComparison.OrdinalIgnoreCase))
        {
            logger.LogError("Demo seeding is refused: set {Variable}=true and run with DOTNET_ENVIRONMENT=Development (never in production).", DemoDataSeeder.AllowVariable);
            return 2;
        }

        var password = Environment.GetEnvironmentVariable(DemoDataSeeder.PasswordVariable);
        if (string.IsNullOrEmpty(password) || password.Length < AuthLimits.PasswordMinLength)
        {
            logger.LogError("Set {Variable} (min {Length} characters). Demo passwords are never hard-coded.", DemoDataSeeder.PasswordVariable, AuthLimits.PasswordMinLength);
            return 2;
        }

        await demoSeeder.SeedAsync(password, cancellationToken);
        return 0;
    }

    public async Task<int> StatusAsync(CancellationToken cancellationToken)
    {
        var applied = (await db.Database.GetAppliedMigrationsAsync(cancellationToken)).ToList();
        var pending = (await db.Database.GetPendingMigrationsAsync(cancellationToken)).ToList();
        logger.LogInformation("Applied ({Count}): {List}", applied.Count, string.Join(", ", applied));
        logger.LogInformation("Pending ({Count}): {List}", pending.Count, string.Join(", ", pending));
        return 0;
    }

    /// <summary>
    /// Creates a NEW administrator account. It never changes an existing account: no role is granted and no password is
    /// set on one. Re-running it for an account that is already an administrator succeeds without changing anything.
    /// </summary>
    public async Task<int> CreateAdminAsync(string? email, string? password, CancellationToken cancellationToken)
    {
        if (!EnsureOwnerConnection())
        {
            return 1;
        }

        if (string.IsNullOrWhiteSpace(email))
        {
            logger.LogError("Pass --email <address>.");
            return 2;
        }

        var address = email.Trim();
        var existing = await userManager.FindByEmailAsync(address) ?? await userManager.FindByNameAsync(address);
        if (existing is not null)
        {
            if (await userManager.IsInRoleAsync(existing, Roles.Administrator))
            {
                logger.LogInformation("{Email} is already an administrator. Nothing was changed; the password was not updated.", address);
                return 0;
            }

            return RefuseExistingAccount(address);
        }

        if (string.IsNullOrEmpty(password) || password.Length < AuthLimits.PasswordMinLength)
        {
            logger.LogError("Set CICEK_ADMIN_PASSWORD (min {Length} characters). Passwords are not accepted as arguments.", AuthLimits.PasswordMinLength);
            return 2;
        }

        try
        {
            return await CreateAdministratorAccountAsync(address, password, cancellationToken);
        }
        catch (DbUpdateException ex) when (errorClassifier.Classify(ex)?.Kind == DatabaseFailureKind.UniqueViolation)
        {
            // Somebody else created the account between the lookup and the insert; the transaction was rolled back.
            return RefuseExistingAccount(address);
        }
    }

    /// <summary>User, role membership and audit entry are written in one transaction: all of them or none.</summary>
    private async Task<int> CreateAdministratorAccountAsync(string address, string password, CancellationToken cancellationToken)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var now = timeProvider.GetUtcNow();
        var user = new AppUser { UserName = address, Email = address, CreatedAt = now };

        var created = await userManager.CreateAsync(user, password);
        if (created.Errors.Any(e => e.Code is nameof(IdentityErrorDescriber.DuplicateUserName) or nameof(IdentityErrorDescriber.DuplicateEmail)))
        {
            return RefuseExistingAccount(address);
        }

        EnsureSucceeded(created, "create administrator");
        EnsureSucceeded(await userManager.AddToRoleAsync(user, Roles.Administrator), "assign Administrator role");
        db.AuditEntries.Add(new AuditEntry(null, AdminProvisionedAction, "User", user.Id.ToString(), "Created by DbMigrator create-admin.", now));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);

        logger.LogInformation("{Email} was created as an administrator.", address);
        return 0;
    }

    private int RefuseExistingAccount(string address)
    {
        logger.LogError(
            "An account for {Email} already exists. Nothing was changed. create-admin only creates new accounts; use a new, dedicated address.",
            address);
        return ExistingAccountExitCode;
    }

    private bool EnsureOwnerConnection()
    {
        if (string.Equals(databaseOptions.Value.Role, DatabaseDeployment.OwnerRole, StringComparison.Ordinal))
        {
            return true;
        }

        logger.LogError(
            "Database:Role is '{Role}'. The migrator must connect as the migrator login with Database:Role={Owner}, so that every object it creates belongs to the schema owner.",
            databaseOptions.Value.Role,
            DatabaseDeployment.OwnerRole);
        return false;
    }

    private static void EnsureSucceeded(IdentityResult result, string action)
    {
        if (!result.Succeeded)
        {
            throw new InvalidOperationException($"Failed to {action}: {string.Join("; ", result.Errors.Select(e => e.Description))}");
        }
    }
}
