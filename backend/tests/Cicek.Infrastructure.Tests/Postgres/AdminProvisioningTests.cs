using Cicek.Application.Authorization;
using Cicek.Application.Common;
using Cicek.DbMigrator;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.Tests.Shared;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>Administrator provisioning (DbMigrator create-admin) against a real PostgreSQL database.</summary>
[Collection(PostgresCollection.Name)]
public sealed class AdminProvisioningTests(PostgresTestDatabase database)
{
    private const string Password = "operator-chosen-password";
    private const string OtherPassword = "customer-chosen-password";

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static string NewAddress() => $"provision.{Guid.NewGuid():N}@example.com";

    [Fact]
    public async Task A_new_address_becomes_an_administrator_with_one_audit_entry()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var address = NewAddress();

        Assert.Equal(0, await CreateAdminAsync(services, address, Password));

        var account = await ReadAsync(services, address);
        Assert.NotNull(account);
        Assert.Equal([Roles.Administrator], account.Roles);
        Assert.True(account.AcceptsPassword);
        Assert.Equal(1, account.ProvisioningAuditEntries);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_existing_non_administrator_account_is_refused_and_left_unchanged(bool differentCasingAndSpaces)
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var address = NewAddress();
        await CreateCustomerAsync(services, address, OtherPassword);
        var before = await ReadAsync(services, address);

        var requested = differentCasingAndSpaces ? $"  {address.ToUpperInvariant()} " : address;
        var exit = await CreateAdminAsync(services, requested, Password);

        Assert.Equal(MigratorCommands.ExistingAccountExitCode, exit);
        var after = await ReadAsync(services, address);
        Assert.NotNull(after);
        Assert.Equal([Roles.Customer], after.Roles);
        Assert.Equal(before!.PasswordHash, after.PasswordHash);
        Assert.False(after.AcceptsPassword);
        Assert.Equal(0, after.ProvisioningAuditEntries);
    }

    [Fact]
    public async Task Repeating_the_command_for_an_administrator_changes_nothing()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var address = NewAddress();
        Assert.Equal(0, await CreateAdminAsync(services, address, Password));
        var before = await ReadAsync(services, address);

        Assert.Equal(0, await CreateAdminAsync(services, address, "a-completely-different-password"));

        var after = await ReadAsync(services, address);
        Assert.Equal(before!.PasswordHash, after!.PasswordHash);
        Assert.Equal(1, after.ProvisioningAuditEntries);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("short")]
    public async Task A_missing_or_short_password_creates_nothing(string? password)
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var address = NewAddress();

        Assert.Equal(2, await CreateAdminAsync(services, address, password));

        Assert.Null(await ReadAsync(services, address));
    }

    [Fact]
    public async Task A_failure_while_assigning_the_role_leaves_no_account_behind()
    {
        database.SkipIfUnavailable();
        // The first validation (creating the user) passes, the second one (saving the role membership) fails.
        await using var failing = Services(s => s.AddSingleton<IUserValidator<AppUser>>(new RejectAfterFirstValidation()));
        var address = NewAddress();

        await Assert.ThrowsAsync<InvalidOperationException>(() => CreateAdminAsync(failing, address, Password));

        await using var services = Services();
        Assert.Null(await ReadAsync(services, address));
    }

    [Fact]
    public async Task Concurrent_runs_for_one_address_create_exactly_one_administrator()
    {
        database.SkipIfUnavailable();
        await using var services = Services();
        var address = NewAddress();

        var exits = await Task.WhenAll(
            Task.Run(() => CreateAdminAsync(services, address, Password), Ct),
            Task.Run(() => CreateAdminAsync(services, address, Password), Ct));

        Assert.Contains(0, exits);
        Assert.All(exits, exit => Assert.Contains(exit, new[] { 0, MigratorCommands.ExistingAccountExitCode }));
        var account = await ReadAsync(services, address);
        Assert.Equal([Roles.Administrator], account!.Roles);
        Assert.Equal(1, account.ProvisioningAuditEntries);
    }

    private ServiceProvider Services(Action<IServiceCollection>? configure = null) =>
        PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration(), services =>
        {
            configure?.Invoke(services);
            services.AddOptions<MigratorOptions>();
            services.AddOptions<MarketplaceOptions>();
            services.AddScoped<DemoDataSeeder>();
            services.AddScoped<MigratorCommands>();
        });

    private static async Task<int> CreateAdminAsync(ServiceProvider services, string address, string? password)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<MigratorCommands>().CreateAdminAsync(address, password, Ct);
    }

    private static async Task CreateCustomerAsync(ServiceProvider services, string address, string password)
    {
        await using var scope = services.CreateAsyncScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<AppUser>>();
        var user = new AppUser { UserName = address, Email = address, CreatedAt = DateTimeOffset.UtcNow };
        Assert.True((await users.CreateAsync(user, password)).Succeeded);
        Assert.True((await users.AddToRoleAsync(user, Roles.Customer)).Succeeded);
    }

    private static async Task<AccountState?> ReadAsync(ServiceProvider services, string address)
    {
        await using var scope = services.CreateAsyncScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<AppUser>>();
        var user = await users.FindByEmailAsync(address);
        if (user is null)
        {
            return null;
        }

        var id = user.Id.ToString();
        var audits = await scope.ServiceProvider.GetRequiredService<AppDbContext>().AuditEntries
            .CountAsync(a => a.EntityId == id && a.Action == MigratorCommands.AdminProvisionedAction, Ct);
        return new AccountState([.. await users.GetRolesAsync(user)], user.PasswordHash, await users.CheckPasswordAsync(user, Password), audits);
    }

    private sealed record AccountState(string[] Roles, string? PasswordHash, bool AcceptsPassword, int ProvisioningAuditEntries);

    private sealed class RejectAfterFirstValidation : IUserValidator<AppUser>
    {
        private int _calls;

        public Task<IdentityResult> ValidateAsync(UserManager<AppUser> manager, AppUser user) =>
            Task.FromResult(Interlocked.Increment(ref _calls) > 1
                ? IdentityResult.Failed(new IdentityError { Code = "test.rejected", Description = "rejected by the test" })
                : IdentityResult.Success);
    }
}
