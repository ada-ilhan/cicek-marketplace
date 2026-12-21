using System.ComponentModel.DataAnnotations;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Configuration section "Database". Credentials are supplied through environment variables
/// (e.g. <c>Database__Password</c>), user-secrets in development, or a secret manager in production;
/// they are never committed.
/// </summary>
public sealed class DatabaseOptions
{
    public const string SectionName = "Database";

    /// <summary>Host name or address of the PostgreSQL server.</summary>
    [Required(AllowEmptyStrings = false)]
    public string Host { get; set; } = string.Empty;

    [Range(1, 65535)]
    public int Port { get; set; } = 5432;

    [Required(AllowEmptyStrings = false)]
    public string Database { get; set; } = string.Empty;

    /// <summary>Login role: <c>cicek_app</c> at runtime, <c>cicek_migrator</c> for the DbMigrator.</summary>
    [Required(AllowEmptyStrings = false)]
    public string Username { get; set; } = string.Empty;

    [Required(AllowEmptyStrings = false)]
    public string Password { get; set; } = string.Empty;

    /// <summary>
    /// Role assumed after connecting (<c>SET ROLE</c> through the startup options). The DbMigrator sets it to the schema
    /// owner role so that every object it creates is owned by that role; the runtime connection leaves it empty.
    /// </summary>
    [RegularExpression("^[a-z_][a-z0-9_]{0,62}\\z", ErrorMessage = "Role must be a plain lower-case PostgreSQL identifier.")]
    public string? Role { get; set; }

    /// <summary>Npgsql SSL mode. Production uses Require, VerifyCA or VerifyFull; local development stacks may use Disable.</summary>
    [Required(AllowEmptyStrings = false)]
    [RegularExpression("^(Disable|Allow|Prefer|Require|VerifyCA|VerifyFull)\\z", ErrorMessage = "SslMode must be one of Disable, Allow, Prefer, Require, VerifyCA, VerifyFull.")]
    public string SslMode { get; set; } = "Require";

    [Range(0, 200)]
    public int MinPoolSize { get; set; }

    [Range(1, 1000)]
    public int MaxPoolSize { get; set; } = 50;

    /// <summary>Seconds to wait for a pooled connection or a new physical connection.</summary>
    [Range(1, 120)]
    public int ConnectionTimeoutSeconds { get; set; } = 15;

    /// <summary>Default command timeout for EF Core commands.</summary>
    [Range(1, 600)]
    public int CommandTimeoutSeconds { get; set; } = 30;

    /// <summary>
    /// Seconds after which a returned connection is closed instead of pooled (0 = unlimited). A finite value
    /// lets the pool rebalance after failover events and firewall idle timeouts.
    /// </summary>
    [Range(0, 86400)]
    public int ConnectionLifetimeSeconds { get; set; } = 1800;

    /// <summary>Server address for operator-facing log lines; never contains credentials.</summary>
    public string Endpoint => $"{Host}:{Port}/{Database}";
}
