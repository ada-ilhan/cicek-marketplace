using Cicek.Application;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Catalog;
using Cicek.Application.Common;
using Cicek.Application.Shops;
using Cicek.Domain.Catalog;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.SharedKernel.Monetary;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>
/// Seller writes racing an administrator's suspension on real PostgreSQL. Every interleaving is forced with independent
/// sessions: a session is known to be blocked from <c>pg_locks</c> (bounded observation only; no sleep decides an outcome),
/// and the 15 s bound only turns a hang into a failure.
/// </summary>
[Collection(PostgresCollection.Name)]
public sealed class ShopStatusRaceTests(PostgresTestDatabase database)
{
    private static readonly Guid RosesCategory = new("0199d6a0-0000-7000-8000-000000000011");
    private static readonly Currency Azn = Currency.FromCode("AZN");
    private static readonly TimeSpan Bound = PostgresSessions.Bound;

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private ServiceProvider AppServices() =>
        PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration(), services =>
        {
            services.AddSingleton(TimeProvider.System);
            services.AddApplication();
            services.AddOptions<MarketplaceOptions>();
        });

    private sealed record Seed(Guid OwnerId, Guid ShopId, Guid[] ProductIds);

    private static async Task<Seed> SeedShopAsync(ServiceProvider services, int products)
    {
        var now = DateTimeOffset.UtcNow;
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var owner = new AppUser { UserName = $"owner.{Guid.NewGuid():N}", Email = "o@example.com", CreatedAt = now };
        db.Users.Add(owner);
        var shop = Shop.Apply(owner.Id, $"status-{Guid.NewGuid():N}"[..30], new ShopProfile("Status Shop", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", ""), now);
        shop.Approve(now);
        db.Shops.Add(shop);
        var category = await db.Categories.SingleAsync(c => c.Id == RosesCategory, Ct);
        var created = Enumerable.Range(0, products)
            .Select(i => Product.Create(shop.Id, category, $"Güller {i}", "", new Money(100m, Azn), 5, now))
            .ToArray();
        db.Products.AddRange(created);
        await db.SaveChangesAsync(Ct);
        return new Seed(owner.Id, shop.Id, [.. created.Select(p => p.Id).Order()]);
    }

    private static async Task SuspendAsync(ServiceProvider services, Guid shopId, TaskCompletionSource<int>? backendPid = null)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        backendPid?.SetResult(await PostgresSessions.PinSessionAsync(db, Ct)); // one pinned session, so its pid can be observed
        var shop = await db.Shops.Include(s => s.Members).SingleAsync(s => s.Id == shopId, Ct);
        shop.Suspend("Policy review", DateTimeOffset.UtcNow);
        await db.SaveChangesAsync(Ct);
    }

    private static ProductUpsertRequest NewProduct(string name) =>
        new(RosesCategory, name, "", 10m, 3, [new ProductImageInput("https://cdn.example.com/x.jpg", "x")], null);

    private static async Task<int> ProductCountAsync(ServiceProvider services, Guid shopId)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().Products.AsNoTracking().CountAsync(p => p.ShopId == shopId, Ct);
    }

    private static async Task<(ShopStatus Status, long Version)> ShopStateAsync(ServiceProvider services, Guid shopId)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var row = await db.Shops.AsNoTracking().Where(s => s.Id == shopId)
            .Select(s => new { s.Status, Version = EF.Property<long>(s, AppDbContext.RowVersionProperty) }).SingleAsync(Ct);
        return (row.Status, row.Version);
    }

    private Task WaitUntilBlockedAsync(int pid) => database.WaitUntilBlockedAsync(pid, Ct);

    private static async Task SwallowAsync(Func<Task> action)
    {
        try
        {
            await action();
        }
        catch (Exception)
        {
            // cleanup only; the body's own failure is the one worth reporting
        }
    }

    [Fact]
    public async Task A_suspension_committed_before_a_seller_write_refuses_it_and_persists_nothing()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 1);
        await SuspendAsync(services, seed.ShopId);

        await using var scope = services.CreateAsyncScope();
        var result = await scope.ServiceProvider.GetRequiredService<SaveShopProductHandler>()
            .HandleAsync(seed.ShopId, null, seed.OwnerId, NewProduct("Late"), Ct);

        Assert.False(result.IsSuccess);
        Assert.Equal("shop.operation_not_allowed", result.Error.Code);
        Assert.Equal(1, await ProductCountAsync(services, seed.ShopId));
    }

    [Fact]
    public async Task A_suspension_waits_for_an_in_flight_seller_write_and_is_ordered_after_it()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 1);
        var before = await ShopStateAsync(services, seed.ShopId);

        await using var seller = services.CreateAsyncScope();
        var sellerDb = seller.ServiceProvider.GetRequiredService<AppDbContext>();
        var operation = await seller.ServiceProvider.GetRequiredService<ShopAccess>()
            .BeginOperationAsync(seed.ShopId, seed.OwnerId, ShopPermission.ManageCatalog, ShopOperation.ManageCatalog, Ct);
        Assert.True(operation.IsSuccess);
        await using var scope = operation.Value;
        sellerDb.Products.Add(Product.Create(seed.ShopId, await sellerDb.Categories.SingleAsync(c => c.Id == RosesCategory, Ct), "In flight", "", new Money(10m, Azn), 3, DateTimeOffset.UtcNow));
        await sellerDb.SaveChangesAsync(Ct);

        var suspensionPid = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var suspension = Task.Run(() => SuspendAsync(services, seed.ShopId, suspensionPid), Ct);
        await WaitUntilBlockedAsync(await suspensionPid.Task.WaitAsync(Bound, Ct));
        Assert.False(suspension.IsCompleted); // waiting behind the seller's shared shop lock

        await scope.CommitAsync(Ct);
        await suspension.WaitAsync(Bound, Ct);

        Assert.Equal(2, await ProductCountAsync(services, seed.ShopId)); // the write is ordered before the suspension
        var after = await ShopStateAsync(services, seed.ShopId);
        Assert.Equal(ShopStatus.Suspended, after.Status);
        Assert.Equal(before.Version + 1, after.Version); // only the suspension touched the shop row (no upgrade by the seller)

        await using var next = services.CreateAsyncScope();
        var late = await next.ServiceProvider.GetRequiredService<SaveShopProductHandler>().HandleAsync(seed.ShopId, null, seed.OwnerId, NewProduct("Later"), Ct);
        Assert.Equal("shop.operation_not_allowed", late.Error?.Code);
        Assert.Equal(2, await ProductCountAsync(services, seed.ShopId));
    }

    [Fact]
    public async Task A_waiting_suspension_does_not_hold_up_other_seller_writes_or_checkout_reservations()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 2);

        await using var first = services.CreateAsyncScope();
        var operation = await first.ServiceProvider.GetRequiredService<ShopAccess>()
            .BeginOperationAsync(seed.ShopId, seed.OwnerId, ShopPermission.ManageCatalog, ShopOperation.ManageCatalog, Ct);
        Assert.True(operation.IsSuccess);
        await using var firstScope = operation.Value;

        var suspensionPid = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var suspension = Task.Run(() => SuspendAsync(services, seed.ShopId, suspensionPid), Ct);
        await WaitUntilBlockedAsync(await suspensionPid.Task.WaitAsync(Bound, Ct));

        // A second seller write and a checkout reservation (both take the shared lock) finish while the suspension waits.
        await using var second = services.CreateAsyncScope();
        var created = await second.ServiceProvider.GetRequiredService<SaveShopProductHandler>()
            .HandleAsync(seed.ShopId, null, seed.OwnerId, NewProduct("Second"), Ct).WaitAsync(Bound, Ct);
        Assert.True(created.IsSuccess);

        await using var checkout = services.CreateAsyncScope();
        var checkoutDb = checkout.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var checkoutTx = await checkoutDb.Database.BeginTransactionAsync(Ct);
        var reserved = await checkout.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(seed.ProductIds[1], 1, 100m, Ct).WaitAsync(Bound, Ct);
        await checkoutTx.CommitAsync(Ct);
        Assert.Equal(StockReservation.Reserved, reserved);
        Assert.False(suspension.IsCompleted);

        await firstScope.CommitAsync(Ct);
        await suspension.WaitAsync(Bound, Ct);
    }

    [Fact]
    public async Task A_seller_write_a_checkout_and_a_waiting_suspension_never_deadlock()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 1);
        var productId = seed.ProductIds[0];

        // A (seller) holds the shared shop lock; C (checkout) holds the product row and the shared shop lock.
        await using var seller = services.CreateAsyncScope();
        var sellerDb = seller.ServiceProvider.GetRequiredService<AppDbContext>();
        var sellerPid = await PostgresSessions.PinSessionAsync(sellerDb, Ct);
        var operation = await seller.ServiceProvider.GetRequiredService<ShopAccess>()
            .BeginOperationAsync(seed.ShopId, seed.OwnerId, ShopPermission.ManageCatalog, ShopOperation.ManageCatalog, Ct);
        Assert.True(operation.IsSuccess);
        await using var sellerScope = operation.Value;

        await using var checkout = services.CreateAsyncScope();
        var checkoutDb = checkout.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var checkoutTx = await checkoutDb.Database.BeginTransactionAsync(Ct);
        Assert.Equal(StockReservation.Reserved, await checkout.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(productId, 1, 100m, Ct));

        // B (suspension) now waits for the shared locks.
        var suspensionPid = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var suspension = Task.Run(() => SuspendAsync(services, seed.ShopId, suspensionPid), Ct);
        await WaitUntilBlockedAsync(await suspensionPid.Task.WaitAsync(Bound, Ct));

        // A writes the same product: it waits for C's row lock (C does not wait for A: shared locks are compatible).
        var sellerWrite = Task.Run(() => sellerDb.Products.Where(p => p.Id == productId)
            .ExecuteUpdateAsync(set => set.SetProperty(p => p.StockQuantity, p => p.StockQuantity + 10), Ct), Ct);
        await WaitUntilBlockedAsync(sellerPid);

        try
        {
            await checkoutTx.CommitAsync(Ct);
            Assert.Equal(1, await sellerWrite.WaitAsync(Bound, Ct));
            await sellerScope.CommitAsync(Ct);
            await suspension.WaitAsync(Bound, Ct);
        }
        finally
        {
            // A failing assertion must not leave sessions blocked while their scopes are disposed: release the blockers first
            // (the checkout's product lock, then the seller's shared shop lock), then wait for the parked work to end.
            await SwallowAsync(() => checkoutTx.RollbackAsync(Ct));
            await SwallowAsync(async () => await sellerScope.DisposeAsync());
            foreach (var task in new[] { sellerWrite, suspension })
            {
                try
                {
                    await task.WaitAsync(Bound, Ct);
                }
                catch (Exception)
                {
                    // the body's own failure is the one worth reporting
                }
            }
        }

        await using var verify = services.CreateAsyncScope();
        var db = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(5 - 1 + 10, await db.Products.AsNoTracking().Where(p => p.Id == productId).Select(p => p.StockQuantity).SingleAsync(Ct));
        Assert.Equal(ShopStatus.Suspended, (await ShopStateAsync(services, seed.ShopId)).Status);
    }

    [Fact]
    public async Task A_profile_save_after_a_concurrent_suspension_fails_instead_of_overwriting_it()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 0);

        // The status check passes (Active) and the shop is tracked; then the suspension commits before the save.
        await using var owner = services.CreateAsyncScope();
        var ownerDb = owner.ServiceProvider.GetRequiredService<AppDbContext>();
        var loaded = await owner.ServiceProvider.GetRequiredService<ShopAccess>()
            .RequireAsync(seed.ShopId, seed.OwnerId, ShopPermission.ManageProfile, ShopOperation.ManageProfile, Ct);
        Assert.True(loaded.IsSuccess);

        await SuspendAsync(services, seed.ShopId);

        loaded.Value.UpdateProfile(new ShopProfile("Edited", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", ""), DateTimeOffset.UtcNow);
        await Assert.ThrowsAsync<ConcurrencyConflictException>(() => ((IAppDbContext)ownerDb).SaveChangesAsync(Ct));

        var state = await ShopStateAsync(services, seed.ShopId);
        Assert.Equal(ShopStatus.Suspended, state.Status);
        await using var verify = services.CreateAsyncScope();
        Assert.Equal("Status Shop", await verify.ServiceProvider.GetRequiredService<AppDbContext>().Shops.AsNoTracking()
            .Where(s => s.Id == seed.ShopId).Select(s => s.Name).SingleAsync(Ct));
    }
}
