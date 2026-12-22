using Cicek.Application.Abstractions.Persistence;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Reports database reachability once at startup, in the background. The API keeps running when PostgreSQL is
/// down (liveness stays green, readiness is red) so orchestrators do not enter a restart loop; the log line
/// tells operators exactly what to check.
/// </summary>
internal sealed class DatabaseStartupCheck(
    IServiceScopeFactory scopes,
    IOptions<DatabaseOptions> options,
    ILogger<DatabaseStartupCheck> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await using var scope = scopes.CreateAsyncScope();
        var probe = scope.ServiceProvider.GetRequiredService<IDatabaseStatusProbe>();
        var status = await probe.GetStatusAsync(stoppingToken);
        var endpoint = options.Value.Endpoint;

        if (!status.IsReachable)
        {
            logger.LogError(
                "PostgreSQL database at {Endpoint} is unreachable ({Failure}). The API is running but /health/ready " +
                "will report Unhealthy. Check Database__Host, Database__Port, Database__Database, Database__Username, " +
                "Database__Password and that the database server is running.",
                endpoint,
                status.FailureCode);
            return;
        }

        if (status.PendingMigrations.Count > 0)
        {
            logger.LogWarning(
                "PostgreSQL database at {Endpoint} has {PendingCount} pending migration(s): {Pending}. Run the DbMigrator.",
                endpoint,
                status.PendingMigrations.Count,
                string.Join(", ", status.PendingMigrations));
            return;
        }

        logger.LogInformation(
            "PostgreSQL database at {Endpoint} reachable; {AppliedCount} migration(s) applied, latest {Latest}.",
            endpoint,
            status.AppliedMigrationCount,
            status.LatestAppliedMigration);
    }
}
