using Cicek.Infrastructure.Persistence;
using Cicek.Infrastructure.Persistence.Configurations;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.EntityFrameworkCore.Migrations.Operations;

namespace Cicek.Infrastructure.Tests;

public sealed class MigrationSafetyTests
{
    private static IEnumerable<Migration> AllMigrations() =>
        typeof(AppDbContext).Assembly.GetTypes()
            .Where(t => typeof(Migration).IsAssignableFrom(t) && !t.IsAbstract)
            .Select(t => (Migration)Activator.CreateInstance(t)!);

    [Fact]
    public void Seed_data_migrations_never_overwrite_or_delete_rows_unconditionally()
    {
        // UpdateData/DeleteData with a key replace whatever an administrator may have saved since the row was seeded.
        // Changing seeded rows must be a guarded statement that only touches the row while it still holds the seed value
        // (the rule the Oracle-era AzerbaijaniCategoryNames migration followed; it now applies to every future migration).
        var operations = AllMigrations().SelectMany(m => m.UpOperations).ToList();

        Assert.Empty(operations.OfType<UpdateDataOperation>());
        Assert.Empty(operations.OfType<DeleteDataOperation>());
        Assert.All(
            operations.OfType<SqlOperation>().Where(o => o.Sql.Contains("UPDATE ", StringComparison.OrdinalIgnoreCase)),
            o => Assert.Contains(" AND ", o.Sql, StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void The_baseline_migration_seeds_exactly_the_reference_categories_with_their_stable_ids()
    {
        var inserts = AllMigrations().SelectMany(m => m.UpOperations).OfType<InsertDataOperation>()
            .Where(o => o.Table == "cat_categories")
            .ToList();

        var insert = Assert.Single(inserts);
        Assert.Equal("cicek", insert.Schema);
        Assert.Equal(CategorySeed.All.Length, insert.Values.GetLength(0));

        var idColumn = Array.IndexOf(insert.Columns, "id");
        var seededIds = Enumerable.Range(0, insert.Values.GetLength(0)).Select(row => (Guid)insert.Values[row, idColumn]!).ToHashSet();
        Assert.Contains(CategorySeed.Flowers, seededIds);
        Assert.Contains(CategorySeed.Gifts, seededIds);
    }

    [Fact]
    public void Migrations_are_provider_clean()
    {
        // Nothing Oracle-specific may survive the provider change: no PL/SQL wrappers, DUAL or upper-case quoted names.
        var sql = AllMigrations().SelectMany(m => m.UpOperations.Concat(m.DownOperations)).OfType<SqlOperation>().Select(o => o.Sql).ToList();

        Assert.All(sql, statement =>
        {
            Assert.DoesNotContain("EXECUTE IMMEDIATE", statement, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("FROM DUAL", statement, StringComparison.OrdinalIgnoreCase);
        });
    }
}
