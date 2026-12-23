using Cicek.Application.Abstractions.Persistence;
using Cicek.Domain.Auditing;
using Cicek.Domain.Carts;
using Cicek.Domain.Catalog;
using Cicek.Domain.Identity;
using Cicek.Domain.Media;
using Cicek.Domain.Ordering;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence.Conventions;
using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Single EF Core context for the modular monolith (ADR-0001). Module tables are distinguished by
/// table-name prefix (idn_ = Identity, …) inside the single "cicek" schema, owned by the cicek_owner role (docs/postgresql-database.md).
/// </summary>
public sealed class AppDbContext : IdentityDbContext<AppUser, AppRole, Guid>, IAppDbContext
{
    /// <summary>Name of the shadow optimistic-concurrency property added to versioned entities.</summary>
    public const string RowVersionProperty = "RowVersion";

    /// <summary>Collation of every text column.</summary>
    public const string TextCollation = "C";

    /// <summary>The one schema that holds every application object. Fixed, so it never depends on connection settings.</summary>
    public const string SchemaName = "cicek";

    public AppDbContext(DbContextOptions<AppDbContext> options)
        : base(options)
    {
    }

    public DbSet<RefreshSession> RefreshSessions => Set<RefreshSession>();

    public DbSet<Shop> Shops => Set<Shop>();

    public DbSet<ShopMember> ShopMembers => Set<ShopMember>();

    public DbSet<ShopSubmission> ShopSubmissions => Set<ShopSubmission>();

    public DbSet<Category> Categories => Set<Category>();

    public DbSet<Product> Products => Set<Product>();

    public DbSet<Cart> Carts => Set<Cart>();

    public DbSet<Checkout> Checkouts => Set<Checkout>();

    public DbSet<Order> Orders => Set<Order>();

    public DbSet<AuditEntry> AuditEntries => Set<AuditEntry>();

    public DbSet<MediaImage> MediaImages => Set<MediaImage>();

    async Task<int> IAppDbContext.SaveChangesAsync(CancellationToken cancellationToken)
    {
        try
        {
            return await SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException ex)
        {
            throw new ConcurrencyConflictException("The data was modified by another request.", ex);
        }
    }

    public void SetExpectedVersion(object entity, long version) =>
        Entry(entity).Property(RowVersionProperty).OriginalValue = version;

    public long GetVersion(object entity) => (long)Entry(entity).Property(RowVersionProperty).CurrentValue!;

    public override int SaveChanges(bool acceptAllChangesOnSuccess)
    {
        IncrementRowVersions();
        return base.SaveChanges(acceptAllChangesOnSuccess);
    }

    public override Task<int> SaveChangesAsync(bool acceptAllChangesOnSuccess, CancellationToken cancellationToken = default)
    {
        IncrementRowVersions();
        return base.SaveChangesAsync(acceptAllChangesOnSuccess, cancellationToken);
    }

    protected override void ConfigureConventions(ModelConfigurationBuilder configurationBuilder)
    {
        // Money and other decimals: numeric(19,4) unless configured otherwise (provider default is numeric without scale).
        configurationBuilder.Properties<decimal>().HavePrecision(19, 4);


    }

    protected override void OnModelCreating(ModelBuilder builder)
    {
        base.OnModelCreating(builder);

        builder.HasDefaultSchema(SchemaName);
        builder.ApplyConfigurationsFromAssembly(typeof(AppDbContext).Assembly);
        SnakeCaseNamingConvention.Apply(builder);
        ApplyBinaryCollation(builder);
    }

    /// <summary>
    /// Binary ("C") collation on every text column, including enum-valued columns stored as strings, independent of the
    /// server's locale: comparisons and ordering stay deterministic and identical to the behaviour the application was built
    /// and tested with. Azerbaijani-aware ordering (ICU) is a separate decision (docs/postgresql-database.md).
    /// </summary>
    private static void ApplyBinaryCollation(ModelBuilder builder)
    {
        foreach (var property in builder.Model.GetEntityTypes().SelectMany(e => e.GetProperties()))
        {
            var storeType = property.GetValueConverter()?.ProviderClrType ?? property.GetProviderClrType() ?? property.ClrType;
            if (storeType == typeof(string) && property.GetCollation() is null)
            {
                property.SetCollation(TextCollation);
            }
        }
    }

    /// <summary>
    /// PostgreSQL's xmin is not a stable, portable version (it changes on any rewrite, including vacuum freezing), so
    /// versioned entities carry a bigint shadow column incremented on every update. EF Core includes
    /// the original value in the UPDATE's WHERE clause and raises DbUpdateConcurrencyException on mismatch.
    /// </summary>
    private void IncrementRowVersions()
    {
        foreach (var entry in ChangeTracker.Entries())
        {
            if (entry.State != EntityState.Modified || entry.Metadata.FindProperty(RowVersionProperty) is null)
            {
                continue;
            }

            var property = entry.Property(RowVersionProperty);
            property.CurrentValue = (long)property.OriginalValue! + 1;
        }
    }
}
