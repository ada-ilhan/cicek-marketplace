using Cicek.Infrastructure;
using Cicek.Infrastructure.Persistence;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;

namespace Cicek.Tests.Shared;

/// <summary>
/// Connection settings for the dedicated PostgreSQL TEST database (provisioned with db/bootstrap/postgresql/provision.sql).
/// Read from user-secrets id "cicek-tests-dev" or environment variables (TestDatabase__MigratorPassword, …).
/// </summary>
public sealed record PostgresTestSettings(
    string Host,
    int Port,
    string Database,
    string MigratorUser,
    string MigratorPassword,
    string AppUser,
    string AppPassword,
    string RuntimeRole)
{
    public static PostgresTestSettings? TryLoad()
    {
        var config = new ConfigurationBuilder()
            .AddUserSecrets("cicek-tests-dev")
            .AddEnvironmentVariables()
            .Build()
            .GetSection("TestDatabase");

        var migratorPassword = config["MigratorPassword"];
        var appPassword = config["AppPassword"];
        if (string.IsNullOrEmpty(migratorPassword) || string.IsNullOrEmpty(appPassword))
        {
            return null;
        }

        return new PostgresTestSettings(
            config["Host"] ?? "localhost",
            int.TryParse(config["Port"], out var port) ? port : 5432,
            config["Database"] ?? "cicek_test",
            config["MigratorUser"] ?? "cicek_migrator",
            migratorPassword,
            config["AppUser"] ?? "cicek_app",
            appPassword,
            config["RuntimeRole"] ?? "cicek_app_role");
    }

    /// <summary>Configuration keys for the deployment connection (migrator login assuming the schema owner role).</summary>
    public Dictionary<string, string?> OwnerConfiguration() => Common(MigratorUser, MigratorPassword, DatabaseDeployment.OwnerRole);

    /// <summary>Configuration keys for the least-privilege runtime connection (as the API uses it).</summary>
    public Dictionary<string, string?> AppConfiguration() => Common(AppUser, AppPassword, role: null);

    public DatabaseOptions OwnerOptions() => Options(MigratorUser, MigratorPassword, DatabaseDeployment.OwnerRole);

    public DatabaseOptions AppOptions() => Options(AppUser, AppPassword, role: null);

    public string OwnerConnectionString() => PostgresConnectionStrings.Build(OwnerOptions());

    public string AppConnectionString() => PostgresConnectionStrings.Build(AppOptions());

    /// <summary>A connection string for the migrator login without assuming the owner role (to prove what the login alone may do).</summary>
    public string MigratorLoginConnectionString() => PostgresConnectionStrings.Build(Options(MigratorUser, MigratorPassword, role: null));

    private Dictionary<string, string?> Common(string user, string password, string? role) => new()
    {
        ["Database:Host"] = Host,
        ["Database:Port"] = Port.ToString(System.Globalization.CultureInfo.InvariantCulture),
        ["Database:Database"] = Database,
        ["Database:Username"] = user,
        ["Database:Password"] = password,
        ["Database:Role"] = role,
        ["Database:SslMode"] = "Disable",
        ["Database:MinPoolSize"] = "0",
    };

    private DatabaseOptions Options(string user, string password, string? role) => new()
    {
        Host = Host,
        Port = Port,
        Database = Database,
        Username = user,
        Password = password,
        Role = role,
        SslMode = "Disable",
        MinPoolSize = 0,
    };
}

/// <summary>
/// Assembly-wide fixture: resets the application schema of the TEST database, then runs the production deployment sequence
/// (<see cref="DatabaseDeployment"/>) against it. A cross-process file lock serialises test assemblies that share the
/// database. When no test database is configured, tests call <see cref="SkipIfUnavailable"/>.
/// </summary>
public sealed class PostgresTestDatabase : IAsyncLifetime
{
    private FileStream? _lock;

    public PostgresTestSettings? Settings { get; private set; }

    public DeploymentResult? Deployment { get; private set; }

    public string? UnavailableReason { get; private set; }

    public void SkipIfUnavailable()
    {
        if (UnavailableReason is not null)
        {
            Assert.Skip(UnavailableReason);
        }
    }

    public PostgresTestSettings RequiredSettings => Settings ?? throw new InvalidOperationException(UnavailableReason);

    public async ValueTask InitializeAsync()
    {
        Settings = PostgresTestSettings.TryLoad();
        if (Settings is null)
        {
            if (string.Equals(Environment.GetEnvironmentVariable("GITHUB_ACTIONS"), "true", StringComparison.OrdinalIgnoreCase))
            {
                // Fail closed: a typo in the CI environment must never turn the privilege and concurrency tests into skips.
                throw new InvalidOperationException("The PostgreSQL test database is not configured, but CI requires it (TestDatabase__MigratorPassword / TestDatabase__AppPassword).");
            }

            UnavailableReason = "PostgreSQL test database not configured (set TestDatabase:MigratorPassword and TestDatabase:AppPassword; see README).";
            return;
        }

        if (!Settings.Database.EndsWith("_test", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"Refusing to reset database '{Settings.Database}': test databases must end with '_test'.");
        }

        _lock = await AcquireLockAsync();
        await ResetSchemaAsync(Settings);
        NpgsqlConnection.ClearAllPools();

        await using var services = CreateServices(Settings.OwnerConfiguration());
        await using var scope = services.CreateAsyncScope();
        Deployment = await scope.ServiceProvider.GetRequiredService<DatabaseDeployment>()
            .DeployAsync(Settings.RuntimeRole, CancellationToken.None);
    }

    public ValueTask DisposeAsync()
    {
        NpgsqlConnection.ClearAllPools();
        _lock?.Dispose();
        return ValueTask.CompletedTask;
    }

    /// <summary>Service provider with the real persistence registrations for the given database configuration.</summary>
    public static ServiceProvider CreateServices(Dictionary<string, string?> databaseConfiguration, Action<IServiceCollection>? configure = null)
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(databaseConfiguration).Build();
        var services = new ServiceCollection();
        configure?.Invoke(services);
        services.AddSingleton<IConfiguration>(configuration);
        services.AddLogging();
        services.AddPersistence();
        return services.BuildServiceProvider(new ServiceProviderOptions { ValidateScopes = true });
    }

    /// <summary>
    /// Drops the application schema with everything in it and creates it again, empty and owned by the owner role. The SQL
    /// re-checks the database name so that it can never run against a non-test database, even with the wrong credentials.
    /// </summary>
    private static async Task ResetSchemaAsync(PostgresTestSettings settings)
    {
        const string resetBlock = """
            DO $reset$
            BEGIN
              IF current_database() NOT LIKE '%\_test' THEN
                RAISE EXCEPTION 'tests.refused: not a test database';
              END IF;
              DROP SCHEMA IF EXISTS cicek CASCADE;
              CREATE SCHEMA cicek AUTHORIZATION cicek_owner;
              REVOKE ALL ON SCHEMA cicek FROM PUBLIC;
            END
            $reset$;
            """;

        await using var connection = new NpgsqlConnection(settings.OwnerConnectionString());
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = resetBlock.Replace("\r\n", "\n", StringComparison.Ordinal);
        await command.ExecuteNonQueryAsync();
    }

    private static async Task<FileStream> AcquireLockAsync()
    {
        var path = Path.Combine(Path.GetTempPath(), "cicek-postgres-test-database.lock");
        var deadline = DateTime.UtcNow.AddMinutes(10);
        while (true)
        {
            try
            {
                return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose);
            }
            catch (IOException) when (DateTime.UtcNow < deadline)
            {
                await Task.Delay(500);
            }
        }
    }
}

[CollectionDefinition(Name)]
public sealed class PostgresCollection : ICollectionFixture<PostgresTestDatabase>
{
    public const string Name = "PostgreSQL";
}
