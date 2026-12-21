using System.Text;
using System.Text.RegularExpressions;
using Cicek.Infrastructure.Persistence;
using Cicek.Infrastructure.Persistence.Conventions;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Metadata;
using Microsoft.EntityFrameworkCore.Storage;

namespace Cicek.Infrastructure.Tests;

/// <summary>PostgreSQL mapping rules verified on the EF Core model (no database needed).</summary>
public sealed partial class ModelConventionTests
{
    private static Microsoft.EntityFrameworkCore.Metadata.IModel DesignModel(AppDbContext db) =>
        db.GetService<Microsoft.EntityFrameworkCore.Metadata.IDesignTimeModel>().Model;

    private static AppDbContext CreateContext() => new AppDbContextDesignTimeFactory().CreateDbContext([]);

    [Fact]
    public void Model_matches_the_latest_migration_snapshot()
    {
        using var db = CreateContext();

        Assert.False(db.Database.HasPendingModelChanges(), "Run `dotnet ef migrations add` — the model changed without a migration.");
    }

    [Fact]
    public void Every_string_column_has_an_explicit_maximum_length()
    {
        using var db = CreateContext();
        var unbounded =
            from entity in DesignModel(db).GetEntityTypes()
            from property in entity.GetProperties()
            where property.ClrType == typeof(string) && property.GetMaxLength() is null
            select $"{entity.GetTableName()}.{property.GetColumnName()}";

        Assert.Empty(unbounded);
    }

    [Fact]
    public void Every_text_column_uses_the_binary_collation()
    {
        using var db = CreateContext();
        var offenders =
            from entity in DesignModel(db).GetEntityTypes()
            from property in entity.GetProperties()
            where (property.GetValueConverter()?.ProviderClrType ?? property.ClrType) == typeof(string) && property.GetCollation() != AppDbContext.TextCollation
            select $"{entity.GetTableName()}.{property.GetColumnName()}";

        Assert.Empty(offenders);
    }

    [Fact]
    public void No_DateTime_properties_are_mapped_use_DateTimeOffset_in_UTC()
    {
        using var db = CreateContext();
        var offenders =
            from entity in DesignModel(db).GetEntityTypes()
            from property in entity.GetProperties()
            where (Nullable.GetUnderlyingType(property.ClrType) ?? property.ClrType) == typeof(DateTime)
            select $"{entity.GetTableName()}.{property.GetColumnName()}";

        Assert.Empty(offenders);
    }

    [Fact]
    public void Time_columns_are_timestamptz_and_the_delivery_date_is_a_plain_date()
    {
        using var db = CreateContext();
        var types =
            (from entity in DesignModel(db).GetEntityTypes()
             from property in entity.GetProperties()
             let clr = Nullable.GetUnderlyingType(property.ClrType) ?? property.ClrType
             where clr == typeof(DateTimeOffset) || clr == typeof(DateOnly)
             select (Column: $"{entity.GetTableName()}.{property.GetColumnName()}", Clr: clr, Store: property.GetColumnType() ?? RelationalTypeFor(db, property)))
            .ToList();

        Assert.NotEmpty(types);
        Assert.All(types.Where(t => t.Clr == typeof(DateTimeOffset)), t => Assert.Equal("timestamp with time zone", t.Store));
        Assert.All(types.Where(t => t.Clr == typeof(DateOnly)), t => Assert.Equal("date", t.Store));
    }

    [Fact]
    public void Guid_keys_are_native_uuid_and_money_is_numeric_19_4()
    {
        using var db = CreateContext();

        foreach (var entity in DesignModel(db).GetEntityTypes())
        {
            foreach (var property in entity.GetProperties())
            {
                var clr = Nullable.GetUnderlyingType(property.ClrType) ?? property.ClrType;
                if (clr == typeof(Guid))
                {
                    Assert.Equal("uuid", property.GetColumnType() ?? RelationalTypeFor(db, property));
                }
                else if (clr == typeof(decimal))
                {
                    Assert.Equal("numeric(19,4)", property.GetColumnType() ?? RelationalTypeFor(db, property));
                }
                else if (clr == typeof(bool))
                {
                    Assert.Equal("boolean", property.GetColumnType() ?? RelationalTypeFor(db, property));
                }
            }
        }
    }

    [Fact]
    public void Versioned_entities_use_an_application_managed_bigint_concurrency_token()
    {
        using var db = CreateContext();
        var versioned = DesignModel(db).GetEntityTypes().Where(e => e.FindProperty(AppDbContext.RowVersionProperty) is not null).ToList();

        Assert.NotEmpty(versioned);
        Assert.All(versioned, entity =>
        {
            var property = entity.FindProperty(AppDbContext.RowVersionProperty)!;
            Assert.True(property.IsConcurrencyToken, $"{entity.GetTableName()}.row_version must be a concurrency token");
            Assert.Equal(typeof(long), property.ClrType);
            Assert.Equal("row_version", property.GetColumnName());
        });
    }

    [Fact]
    public void Decimals_have_explicit_precision_and_scale()
    {
        using var db = CreateContext();
        var offenders =
            from entity in DesignModel(db).GetEntityTypes()
            from property in entity.GetProperties()
            where (Nullable.GetUnderlyingType(property.ClrType) ?? property.ClrType) == typeof(decimal)
                  && (property.GetPrecision() is null || property.GetScale() is null)
            select property.Name;

        Assert.Empty(offenders);
    }

    [Fact]
    public void All_objects_live_in_the_application_schema()
    {
        using var db = CreateContext();

        Assert.All(DesignModel(db).GetEntityTypes(), entity => Assert.Equal(AppDbContext.SchemaName, entity.GetSchema()));
    }

    [Fact]
    public void All_database_identifiers_are_lower_case_snake_case_within_the_63_byte_limit_and_unique()
    {
        using var db = CreateContext();
        var names = new List<string>();
        foreach (var entity in DesignModel(db).GetEntityTypes())
        {
            var table = entity.GetTableName()!;
            var store = StoreObjectIdentifier.Table(table, entity.GetSchema());
            names.Add(table);
            names.AddRange(entity.GetProperties().Select(p => p.GetColumnName(store)!).Select(c => $"{table}.{c}"));
            names.AddRange(entity.GetKeys().Select(k => k.GetName()!));
            names.AddRange(entity.GetForeignKeys().Select(f => f.GetConstraintName()!));
            names.AddRange(entity.GetIndexes().Select(i => i.GetDatabaseName()!));
            names.AddRange(entity.GetCheckConstraints().Select(c => c.Name!));
        }

        foreach (var name in names)
        {
            foreach (var part in name.Split('.'))
            {
                Assert.Matches(PostgresIdentifier(), part);
                Assert.True(Encoding.UTF8.GetByteCount(part) <= SnakeCaseNamingConvention.MaxIdentifierBytes, $"{part} exceeds 63 bytes (PostgreSQL would truncate it silently)");
            }
        }

        // Constraint, key and index names are unique per schema; column names only per table.
        var schemaObjects = names.Where(n => !n.Contains('.', StringComparison.Ordinal)).ToList();
        Assert.Equal(schemaObjects.Count, schemaObjects.Distinct(StringComparer.Ordinal).Count());
    }

    [Theory]
    [InlineData("NormalizedUserName", "normalized_user_name")]
    [InlineData("IPAddress", "ip_address")]
    [InlineData("IDN_USERS", "idn_users")]
    [InlineData("Id", "id")]
    [InlineData("Line2Text", "line2_text")]
    [InlineData("RowVersion", "row_version")]
    public void Snake_case_conversion(string input, string expected)
    {
        Assert.Equal(expected, SnakeCaseNamingConvention.ToSnakeCase(input));
    }

    [Fact]
    public void Identifiers_longer_than_the_limit_are_shortened_deterministically_and_distinctly()
    {
        var first = "fk_" + new string('a', 70) + "_one";
        var second = "fk_" + new string('a', 70) + "_two";

        var shortFirst = SnakeCaseNamingConvention.Limit(first);
        var shortSecond = SnakeCaseNamingConvention.Limit(second);

        Assert.True(Encoding.UTF8.GetByteCount(shortFirst) <= SnakeCaseNamingConvention.MaxIdentifierBytes);
        Assert.Equal(shortFirst, SnakeCaseNamingConvention.Limit(first));
        Assert.NotEqual(shortFirst, shortSecond);
        Assert.Equal("fk_short", SnakeCaseNamingConvention.Limit("fk_short"));
    }

    private static string? RelationalTypeFor(AppDbContext db, IProperty property) =>
        db.GetService<IRelationalTypeMappingSource>().FindMapping(property)?.StoreType;

    [GeneratedRegex("^[a-z_][a-z0-9_]*$")]
    private static partial Regex PostgresIdentifier();
}
