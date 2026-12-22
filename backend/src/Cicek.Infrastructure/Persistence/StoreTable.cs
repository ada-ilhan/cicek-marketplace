using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;

namespace Cicek.Infrastructure.Persistence;

/// <summary>Resolves the quoted table and column names of an entity from the EF model, for the few hand-written locking statements.</summary>
internal static class StoreTable
{
    public static (string Name, Func<string, string> Column) Of<TEntity>(DbContext db)
    {
        var entityType = db.Model.FindEntityType(typeof(TEntity))!;
        var store = StoreObjectIdentifier.Table(entityType.GetTableName()!, entityType.GetSchema());
        return (
            $"\"{store.Schema}\".\"{store.Name}\"",
            property => $"\"{entityType.FindProperty(property)!.GetColumnName(store)}\"");
    }
}
