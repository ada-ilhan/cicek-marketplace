using System.Security.Cryptography;
using System.Text;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;

namespace Cicek.Infrastructure.Persistence.Conventions;

/// <summary>
/// Renames tables, columns, keys, foreign keys and indexes to lower-case snake case (e.g. <c>normalized_email</c>).
/// Lower-case names need no quoting in SQL, psql or DBA tooling. Constraint and index names are prefixed with their
/// table name so that they stay unique per schema and readable in error messages. PostgreSQL silently truncates
/// identifiers longer than 63 bytes, which could make two different constraints collide, so longer generated names are
/// shortened deterministically with a hash suffix instead.
/// </summary>
internal static class SnakeCaseNamingConvention
{
    /// <summary>PostgreSQL's identifier limit (NAMEDATALEN - 1) in bytes.</summary>
    public const int MaxIdentifierBytes = 63;

    public static void Apply(ModelBuilder modelBuilder)
    {
        foreach (var entity in modelBuilder.Model.GetEntityTypes())
        {
            var tableName = entity.GetTableName();
            if (tableName is null)
            {
                continue;
            }

            tableName = ToSnakeCase(tableName);
            entity.SetTableName(tableName);
            var table = StoreObjectIdentifier.Table(tableName, entity.GetSchema());

            foreach (var property in entity.GetProperties())
            {
                var column = property.GetColumnName(table) ?? property.Name;
                property.SetColumnName(ToSnakeCase(column));
            }

            foreach (var key in entity.GetKeys())
            {
                var columns = string.Join("_", key.Properties.Select(p => ToSnakeCase(p.Name)));
                key.SetName(Limit(key.IsPrimaryKey() ? $"pk_{tableName}" : $"ak_{tableName}_{columns}"));
            }

            foreach (var foreignKey in entity.GetForeignKeys())
            {
                var principal = ToSnakeCase(foreignKey.PrincipalEntityType.GetTableName() ?? foreignKey.PrincipalEntityType.ShortName());
                var columns = string.Join("_", foreignKey.Properties.Select(p => ToSnakeCase(p.Name)));
                foreignKey.SetConstraintName(Limit($"fk_{tableName}_{principal}_{columns}"));
            }

            foreach (var index in entity.GetIndexes())
            {
                var columns = string.Join("_", index.Properties.Select(p => ToSnakeCase(p.Name)));
                index.SetDatabaseName(Limit($"{(index.IsUnique ? "ux" : "ix")}_{tableName}_{columns}"));
            }
        }
    }

    /// <summary>"NormalizedUserName" → "normalized_user_name"; "IPAddress" → "ip_address"; "IDN_USERS" → "idn_users".</summary>
    public static string ToSnakeCase(string name)
    {
        var builder = new StringBuilder(name.Length + 8);
        for (var i = 0; i < name.Length; i++)
        {
            var current = name[i];
            if (char.IsUpper(current) && i > 0)
            {
                var previous = name[i - 1];
                var nextIsLower = i + 1 < name.Length && char.IsLower(name[i + 1]);
                if (previous != '_' && (char.IsLower(previous) || char.IsDigit(previous) || (char.IsUpper(previous) && nextIsLower)))
                {
                    builder.Append('_');
                }
            }

            builder.Append(char.ToLowerInvariant(current));
        }

        return builder.ToString();
    }

    /// <summary>Returns the name unchanged when it fits, otherwise a 54-character prefix, an underscore and 8 hex digits of its SHA-256.</summary>
    public static string Limit(string name)
    {
        if (Encoding.UTF8.GetByteCount(name) <= MaxIdentifierBytes)
        {
            return name;
        }

        var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(name)))[..8];
        return $"{name[..54]}_{hash}";
    }
}
