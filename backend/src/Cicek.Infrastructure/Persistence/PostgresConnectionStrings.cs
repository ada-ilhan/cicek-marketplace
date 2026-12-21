using Npgsql;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Builds Npgsql connection strings from structured options. Using the builder (instead of string concatenation)
/// prevents configuration values from injecting extra connection attributes.
/// </summary>
public static class PostgresConnectionStrings
{
    public static string Build(DatabaseOptions options)
    {
        var builder = new NpgsqlConnectionStringBuilder
        {
            Host = options.Host,
            Port = options.Port,
            Database = options.Database,
            Username = options.Username,
            Password = options.Password,
            SslMode = Enum.Parse<SslMode>(options.SslMode),
            Pooling = true,
            MinPoolSize = options.MinPoolSize,
            MaxPoolSize = options.MaxPoolSize,
            Timeout = options.ConnectionTimeoutSeconds,
            ConnectionLifetime = options.ConnectionLifetimeSeconds,
            CommandTimeout = options.CommandTimeoutSeconds,

            // The application schema is the only one on the search path: an unqualified name can never resolve to "public".
            SearchPath = AppDbContext.SchemaName,
            ApplicationName = "cicek",

            // Constraint violations carry key values in their detail text; keep them out of exceptions and logs.
            IncludeErrorDetail = false,

            // Keep credentials out of NpgsqlConnection.ConnectionString after open.
            PersistSecurityInfo = false,
        };

        if (!string.IsNullOrEmpty(options.Role))
        {
            // Validated as a plain identifier by DatabaseOptions, so it cannot add further options.
            builder.Options = $"-c role={options.Role}";
        }

        return builder.ConnectionString;
    }
}
