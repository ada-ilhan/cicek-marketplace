using Cicek.Application;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Common;
using Cicek.Domain.Catalog;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.SharedKernel.Monetary;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>
/// A shop that is suspended while a checkout is reserving its stock. Each test forces the exact interleaving with real,
/// independent PostgreSQL sessions: a session is known to be blocked by looking at <c>pg_locks</c> (bounded polling for
/// that fact only; no sleeps decide an outcome).
/// </summary>
[Collection(PostgresCollection.Name)]
public sealed class StockShopRaceTests(PostgresTestDatabase database)
{
    private static readonly Guid RosesCategory = new("0199d6a0-0000-7000-8000-000000000011");
    private static readonly Currency Azn = Currency.FromCode("AZN");
    private static readonly TimeSpan Bound = TimeSpan.FromSeconds(15);

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private ServiceProvider AppServices() =>
        PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration(), services =>
        {
            services.AddApplication();
            services.AddOptions<MarketplaceOptions>();
        });

    private static async Task<(Guid ShopId, Guid[] ProductIds)> SeedShopAsync(ServiceProvider services, int products)
    {
        var now = DateTimeOffset.UtcNow;
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var owner = new AppUser { UserName = $"owner.{Guid.NewGuid():N}", Email = "o@example.com", CreatedAt = now };
        db.Users.Add(owner);
        var shop = Shop.Apply(owner.Id, $"race-{Guid.NewGuid():N}"[..30], new ShopProfile("Race Shop", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", ""), now);
        shop.Approve(now);
        db.Shops.Add(shop);
        var category = await db.Categories.SingleAsync(c => c.Id == RosesCategory, Ct);
        var created = Enumerable.Range(0, products)
            .Select(i => Product.Create(shop.Id, category, $"Güller {i}", "", new Money(100m, Azn), 5, now))
            .ToArray();
        db.Products.AddRange(created);
        await db.SaveChangesAsync(Ct);
        return (shop.Id, created.Select(p => p.Id).ToArray());
    }

    private static async Task SuspendAsync(ServiceProvider services, Guid shopId, TaskCompletionSource<int>? backendPid = null)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await db.Database.OpenConnectionAsync(Ct); // one session for the whole operation, so its pid can be observed
        backendPid?.SetResult(await BackendPidAsync(db));
        var shop = await db.Shops.Include(s => s.Members).SingleAsync(s => s.Id == shopId, Ct);
        shop.Deactivate(DateTimeOffset.UtcNow);
        await db.SaveChangesAsync(Ct);
    }

    private static async Task<int> BackendPidAsync(AppDbContext db) =>
        (await db.Database.SqlQueryRaw<int>("SELECT pg_backend_pid() AS \"Value\"").ToListAsync(Ct)).Single();

    private async Task WaitUntilBlockedAsync(int pid)
    {
        await using var observer = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await observer.OpenAsync(Ct);
        var deadline = DateTime.UtcNow + Bound;
        while (DateTime.UtcNow < deadline)
        {
            await using var command = new NpgsqlCommand("SELECT count(*) FROM pg_catalog.pg_locks WHERE pid = @pid AND NOT granted", observer);
            command.Parameters.AddWithValue("pid", pid);
            if ((long)(await command.ExecuteScalarAsync(Ct))! > 0)
            {
                return;
            }

            await Task.Delay(20, Ct);
        }

        Assert.Fail($"Session {pid} never blocked on a lock within {Bound}.");
    }

    /// <summary>A session that locks the product row (as a competing checkout would) and holds the lock until released.</summary>
    private async Task<(NpgsqlConnection Connection, NpgsqlTransaction Transaction)> HoldProductLockAsync(Guid productId)
    {
        var connection = new NpgsqlConnection(database.RequiredSettings.AppConnectionString());
        await connection.OpenAsync(Ct);
        var transaction = await connection.BeginTransactionAsync(Ct);
        await using var command = new NpgsqlCommand("UPDATE cicek.cat_products SET stock_quantity = stock_quantity WHERE id = @id", connection, transaction);
        command.Parameters.AddWithValue("id", productId);
        Assert.Equal(1, await command.ExecuteNonQueryAsync(Ct));
        return (connection, transaction);
    }

    [Fact]
    public async Task A_suspension_committed_while_the_reservation_waits_for_the_product_lock_refuses_the_reservation()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var (shopId, products) = await SeedShopAsync(services, 1);
        var productId = products[0];
        var (holder, holding) = await HoldProductLockAsync(productId);
        await using var _ = holder;

        await using var scope = services.CreateAsyncScope();
        var checkoutDb = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var checkout = await checkoutDb.Database.BeginTransactionAsync(Ct);
        var checkoutPid = await BackendPidAsync(checkoutDb);
        var reservation = Task.Run(() => scope.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(productId, 1, 100m, Ct), Ct);
        await WaitUntilBlockedAsync(checkoutPid); // the UPDATE has taken its snapshot and now waits for the product row

        await SuspendAsync(services, shopId); // commits while the reservation is waiting
        await holding.CommitAsync(Ct);
        var result = await reservation.WaitAsync(Bound, Ct);
        await checkout.RollbackAsync(Ct);

        Assert.Equal(StockReservation.Unavailable, result);
        await using var verify = services.CreateAsyncScope();
        Assert.Equal(5, await verify.ServiceProvider.GetRequiredService<AppDbContext>().Products.AsNoTracking()
            .Where(p => p.Id == productId).Select(p => p.StockQuantity).SingleAsync(Ct));
    }

    [Fact]
    public async Task A_suspension_waits_for_an_in_flight_reservation_and_is_ordered_after_it()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var (shopId, products) = await SeedShopAsync(services, 1);
        var productId = products[0];

        await using var scope = services.CreateAsyncScope();
        var checkoutDb = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var checkout = await checkoutDb.Database.BeginTransactionAsync(Ct);
        Assert.Equal(StockReservation.Reserved, await scope.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(productId, 1, 100m, Ct));

        // The suspension commits only after the checkout: the order exists, and the suspension then applies without a conflict error.
        var suspensionPid = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var suspension = Task.Run(() => SuspendAsync(services, shopId, suspensionPid), Ct);
        await WaitUntilBlockedAsync(await suspensionPid.Task.WaitAsync(Bound, Ct));
        Assert.False(suspension.IsCompleted);
        await checkout.CommitAsync(Ct);
        await suspension.WaitAsync(Bound, Ct);

        await using var verify = services.CreateAsyncScope();
        var db = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(4, await db.Products.AsNoTracking().Where(p => p.Id == productId).Select(p => p.StockQuantity).SingleAsync(Ct));
        Assert.NotEqual(ShopStatus.Active, await db.Shops.AsNoTracking().Where(s => s.Id == shopId).Select(s => s.Status).SingleAsync(Ct));
    }

    [Fact]
    public async Task Reservations_in_the_same_shop_are_not_held_up_by_a_waiting_suspension()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var (shopId, products) = await SeedShopAsync(services, 2);

        await using var first = services.CreateAsyncScope();
        var firstDb = first.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var firstTx = await firstDb.Database.BeginTransactionAsync(Ct);
        Assert.Equal(StockReservation.Reserved, await first.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(products[0], 1, 100m, Ct));

        var suspensionPid = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var suspension = Task.Run(() => SuspendAsync(services, shopId, suspensionPid), Ct);
        await WaitUntilBlockedAsync(await suspensionPid.Task.WaitAsync(Bound, Ct));
        Assert.False(suspension.IsCompleted); // waiting behind the first checkout's share lock

        // A second checkout of another product of the same shop must neither wait for the suspension nor deadlock with it.
        await using var second = services.CreateAsyncScope();
        var secondDb = second.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var secondTx = await secondDb.Database.BeginTransactionAsync(Ct);
        var reserved = await second.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(products[1], 1, 100m, Ct).WaitAsync(Bound, Ct);
        await secondTx.CommitAsync(Ct);
        await firstTx.CommitAsync(Ct);
        await suspension.WaitAsync(Bound, Ct);

        Assert.Equal(StockReservation.Reserved, reserved);
    }
}
