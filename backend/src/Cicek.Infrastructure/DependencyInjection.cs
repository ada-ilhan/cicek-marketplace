using Cicek.Application.Abstractions.Identity;
using Cicek.Application.Abstractions.Media;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Auth;
using Cicek.Application.Common;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Media;
using Cicek.Infrastructure.Persistence;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Microsoft.Extensions.Options;

namespace Cicek.Infrastructure;

public static class DependencyInjection
{
    public const string ReadinessTag = "ready";

    /// <summary>PostgreSQL persistence + identity stores. Used by both the API and the DbMigrator.</summary>
    public static IServiceCollection AddPersistence(this IServiceCollection services)
    {
        services.AddOptions<DatabaseOptions>()
            .BindConfiguration(DatabaseOptions.SectionName)
            .ValidateDataAnnotations()
            .ValidateOnStart();

        services.AddDbContext<AppDbContext>((sp, options) =>
        {
            var db = sp.GetRequiredService<IOptions<DatabaseOptions>>().Value;
            ConfigureNpgsql(options, PostgresConnectionStrings.Build(db), db.CommandTimeoutSeconds);
        });

        services.AddSingleton<IDatabaseErrorClassifier, PostgresErrorClassifier>();
        services.AddScoped<IDatabaseStatusProbe, DatabaseStatusProbe>();
        services.TryAddTimeProvider();

        services.AddIdentityCore<AppUser>(options =>
            {
                // NIST SP 800-63B: length, not composition rules. Upper bound enforced by validators.
                options.Password.RequiredLength = AuthLimits.PasswordMinLength;
                options.Password.RequireDigit = false;
                options.Password.RequireLowercase = false;
                options.Password.RequireUppercase = false;
                options.Password.RequireNonAlphanumeric = false;
                options.Password.RequiredUniqueChars = 4;

                options.Lockout.AllowedForNewUsers = true;
                options.Lockout.MaxFailedAccessAttempts = 5;
                options.Lockout.DefaultLockoutTimeSpan = TimeSpan.FromMinutes(15);

                options.User.RequireUniqueEmail = true;

                // Usernames are email addresses, which are validated separately; allow any character.
                options.User.AllowedUserNameCharacters = string.Empty;
            })
            .AddRoles<AppRole>()
            .AddEntityFrameworkStores<AppDbContext>();

        services.AddScoped<IUserAccounts, IdentityUserAccounts>();
        services.AddScoped<IUserDirectory, UserDirectory>();
        services.AddScoped<IRefreshSessionStore, RefreshSessionStore>();
        services.AddScoped<IAppDbContext>(sp => sp.GetRequiredService<AppDbContext>());
        services.AddScoped<IProductStock, ProductStock>();
        services.AddScoped<ICartLock, CartLock>();
        services.AddScoped<IShopStatusLock, ShopStatusLock>();
        services.AddScoped<IShopMediaQuotaLock, ShopMediaQuotaLock>();
        services.AddScoped<IShopApplicantLock, ShopApplicantLock>();

        services.AddOptions<MediaOptions>()
            .BindConfiguration(MediaOptions.SectionName)
            .ValidateDataAnnotations()
            .Validate(o => o.Provider is "None" or "Local", "Media:Provider must be 'None' or 'Local'.")
            .Validate(o => o.Provider != "Local" || !string.IsNullOrWhiteSpace(o.LocalPath), "Media:LocalPath is required for the Local provider.")
            .ValidateOnStart();
        services.AddSingleton<IImageStorage>(sp =>
            sp.GetRequiredService<IOptions<MediaOptions>>().Value.Provider == "Local"
                ? ActivatorUtilities.CreateInstance<LocalFileImageStorage>(sp)
                : new UnconfiguredImageStorage());
        services.AddScoped<SchemaPrivilegeSynchronizer>();
        services.AddScoped<DatabaseDeployment>();

        return services;
    }

    /// <summary>Runtime-only additions: readiness health check, startup connectivity report, unpaid-order expiry.</summary>
    public static IServiceCollection AddPersistenceDiagnostics(this IServiceCollection services)
    {
        services.AddHealthChecks()
            .AddCheck<DatabaseHealthCheck>("database", HealthStatus.Unhealthy, [ReadinessTag], TimeSpan.FromSeconds(10));
        services.AddHostedService<DatabaseStartupCheck>();
        services.AddHostedService<BackgroundJobs.OrderExpiryWorker>();
        return services;
    }

    /// <summary>Single place for PostgreSQL provider settings so runtime, migrator, design-time tooling and tests agree.</summary>
    internal static void ConfigureNpgsql(DbContextOptionsBuilder options, string connectionString, int commandTimeoutSeconds)
    {
        options.UseNpgsql(connectionString, npgsql =>
        {
            npgsql.MigrationsHistoryTable("__ef_migrations_history", AppDbContext.SchemaName);
            npgsql.MigrationsAssembly(typeof(AppDbContext).Assembly.GetName().Name);
            npgsql.CommandTimeout(commandTimeoutSeconds);

            // No automatic retrying execution strategy (EnableRetryOnFailure): a retried unit of work might already have
            // committed. Retries are decided per use case together with idempotency keys (docs/postgresql-database.md).
        });
    }
    private static void TryAddTimeProvider(this IServiceCollection services)
    {
        if (services.All(d => d.ServiceType != typeof(TimeProvider)))
        {
            services.AddSingleton(TimeProvider.System);
        }
    }
}
