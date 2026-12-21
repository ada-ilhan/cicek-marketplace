using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;

namespace Cicek.Infrastructure.Persistence;

/// <summary>
/// Used by <c>dotnet ef migrations add/script</c>. Generating migrations and scripts needs no live
/// database, so the connection string is a non-functional placeholder. Migrations are applied with the
/// DbMigrator (never <c>dotnet ef database update</c>), so that runtime grants are synchronized afterwards.
/// </summary>
internal sealed class AppDbContextDesignTimeFactory : IDesignTimeDbContextFactory<AppDbContext>
{
    public AppDbContext CreateDbContext(string[] args)
    {
        var builder = new DbContextOptionsBuilder<AppDbContext>();
        DependencyInjection.ConfigureNpgsql(builder, "Host=localhost;Port=1;Database=design_time;Username=design_time;Password=unused", commandTimeoutSeconds: 30);
        return new AppDbContext(builder.Options);
    }
}
