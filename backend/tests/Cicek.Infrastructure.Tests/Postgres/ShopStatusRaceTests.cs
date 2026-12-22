using Cicek.Application;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Catalog;
using Cicek.Application.Common;
using Cicek.Application.Media;
using Cicek.Application.Ordering;
using Cicek.Application.Shops;
using Cicek.Domain.Catalog;
using Cicek.Domain.Commissions;
using Cicek.Domain.Media;
using Cicek.Domain.Ordering;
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

    private ServiceProvider AppServices(string? mediaDirectory = null)
    {
        var configuration = database.RequiredSettings.AppConfiguration();
        if (mediaDirectory is not null)
        {
            configuration["Media:Provider"] = "Local"; // real file storage in a throw-away directory
            configuration["Media:LocalPath"] = mediaDirectory;
        }

        return PostgresTestDatabase.CreateServices(configuration, services =>
        {
            services.AddSingleton(TimeProvider.System);
            services.AddApplication();
            services.AddOptions<MarketplaceOptions>();
        });
    }

    private sealed record Seed(Guid OwnerId, Guid ShopId, Guid[] ProductIds);

    private static async Task<Seed> SeedShopAsync(ServiceProvider services, int products, bool approve = true, int images = 0)
    {
        var now = DateTimeOffset.UtcNow;
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var owner = new AppUser { UserName = $"owner.{Guid.NewGuid():N}", Email = "o@example.com", CreatedAt = now };
        db.Users.Add(owner);
        var shop = Shop.Apply(owner.Id, $"status-{Guid.NewGuid():N}"[..30], new ShopProfile("Status Shop", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", ""), now);
        if (approve)
        {
            shop.Approve(now);
        }

        db.Shops.Add(shop);
        for (var i = 0; i < images; i++)
        {
            db.MediaImages.Add(MediaImage.Create(shop.Id, ImageType.Png, 100, owner.Id, now));
        }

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

    [Fact]
    public async Task A_seller_write_behind_a_stuck_suspension_times_out_as_transient_contention_and_writes_nothing()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 1);

        // An administrator's suspension holds the shop row exclusively and has not committed (the lock is the only thing waited for).
        await using var admin = services.CreateAsyncScope();
        var adminDb = admin.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var adminTx = await adminDb.Database.BeginTransactionAsync(Ct);
        var shop = await adminDb.Shops.Include(s => s.Members).SingleAsync(s => s.Id == seed.ShopId, Ct);
        shop.Suspend("Policy review", DateTimeOffset.UtcNow);
        await adminDb.SaveChangesAsync(Ct);

        await using var seller = services.CreateAsyncScope();
        var sellerDb = seller.ServiceProvider.GetRequiredService<AppDbContext>();
        var statusLock = new ShopStatusLock(sellerDb) { LockTimeout = TimeSpan.FromMilliseconds(300) };
        await sellerDb.Database.OpenConnectionAsync(Ct); // one physical connection for the whole test, to inspect it afterwards
        PostgresException failure;
        await using (var sellerTx = await sellerDb.Database.BeginTransactionAsync(Ct))
        {
            failure = await Assert.ThrowsAsync<PostgresException>(() => statusLock.LockSharedAsync(seed.ShopId, Ct).WaitAsync(Bound, Ct));
        } // disposing without commit rolls the seller transaction back

        Assert.Equal("55P03", failure.SqlState);
        Assert.Equal(DatabaseFailureKind.TransientContention, new PostgresErrorClassifier().Classify(failure)?.Kind);

        // Nothing leaked: the setting reverted with the transaction (pooled connection stays clean) and nothing was written.
        var connection = (NpgsqlConnection)sellerDb.Database.GetDbConnection();
        await using (var show = new NpgsqlCommand("SELECT current_setting('lock_timeout')", connection))
        {
            Assert.Equal("0", await show.ExecuteScalarAsync(Ct));
        }

        await adminTx.RollbackAsync(Ct);
        Assert.Equal(ShopStatus.Active, (await ShopStateAsync(services, seed.ShopId)).Status);
        Assert.Equal(1, await ProductCountAsync(services, seed.ShopId));

        // The shop is usable again straight away.
        await using var after = services.CreateAsyncScope();
        var created = await after.ServiceProvider.GetRequiredService<SaveShopProductHandler>().HandleAsync(seed.ShopId, null, seed.OwnerId, NewProduct("After"), Ct);
        Assert.True(created.IsSuccess);
    }

    // ---- Media quota ---------------------------------------------------------------------------------------

    private static readonly byte[] PngBytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0x0D, 0x49, 0x48, 0x44, 0x52];

    private static async Task<int> MediaRowsAsync(ServiceProvider services, Guid shopId)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().MediaImages.AsNoTracking().CountAsync(m => m.ShopId == shopId, Ct);
    }

    private static string NewMediaDirectory()
    {
        var path = Path.Combine(Path.GetTempPath(), "cicek-quota-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(path);
        return path;
    }

    private static int StoredObjects(string directory) => Directory.GetFiles(directory, "*", SearchOption.AllDirectories).Length;

    private static void RemoveQuietly(string directory)
    {
        try
        {
            Directory.Delete(directory, recursive: true);
        }
        catch (IOException)
        {
            // best effort cleanup of the throw-away folder
        }
    }

    [Fact]
    public async Task Concurrent_uploads_near_the_quota_take_turns_and_the_later_one_is_refused_and_cleaned_up()
    {
        database.SkipIfUnavailable();
        var directory = NewMediaDirectory();
        try
        {
            await using var services = AppServices(directory);
            var seed = await SeedShopAsync(services, 0, approve: false, images: 4); // pending: the quota is 5

            // A is authorized and has counted 4, inserted its row, and has not committed yet.
            await using var first = services.CreateAsyncScope();
            var firstDb = first.ServiceProvider.GetRequiredService<AppDbContext>();
            var operation = await first.ServiceProvider.GetRequiredService<ShopAccess>()
                .BeginOperationAsync(seed.ShopId, seed.OwnerId, ShopPermission.ManageCatalog, ShopOperation.ManageMedia, Ct);
            Assert.True(operation.IsSuccess);
            await using var firstScope = operation.Value;
            await first.ServiceProvider.GetRequiredService<IShopMediaQuotaLock>().LockAsync(seed.ShopId, Ct);
            Assert.Equal(4, await firstDb.MediaImages.CountAsync(m => m.ShopId == seed.ShopId, Ct));
            firstDb.MediaImages.Add(MediaImage.Create(seed.ShopId, ImageType.Png, 100, seed.OwnerId, DateTimeOffset.UtcNow));
            await firstDb.SaveChangesAsync(Ct);

            // B is the real upload handler on its own connection: it stores its bytes, then waits for A's quota lock.
            await using var second = services.CreateAsyncScope();
            var secondPid = await PostgresSessions.PinSessionAsync(second.ServiceProvider.GetRequiredService<AppDbContext>(), Ct);
            var upload = Task.Run(() => second.ServiceProvider.GetRequiredService<UploadShopImageHandler>()
                .HandleAsync(seed.ShopId, seed.OwnerId, new MemoryStream(PngBytes), Ct), Ct);
            try
            {
                await WaitUntilBlockedAsync(secondPid);
                Assert.False(upload.IsCompleted);
                Assert.Equal(1, StoredObjects(directory)); // B's bytes are stored; no database lock was held while they were written

                await firstScope.CommitAsync(Ct);
                var result = await upload.WaitAsync(Bound, Ct);

                Assert.False(result.IsSuccess);
                Assert.Equal("media.limit_reached", result.Error.Code);
            }
            finally
            {
                await SwallowAsync(async () => await firstScope.DisposeAsync());
                await SwallowAsync(() => upload.WaitAsync(Bound, Ct));
            }

            Assert.Equal(5, await MediaRowsAsync(services, seed.ShopId));
            Assert.Equal(0, StoredObjects(directory)); // the refused upload left no usable (or orphaned) object behind
        }
        finally
        {
            RemoveQuietly(directory);
        }
    }

    [Fact]
    public async Task Many_simultaneous_uploads_never_commit_more_images_than_the_quota()
    {
        database.SkipIfUnavailable();
        var directory = NewMediaDirectory();
        try
        {
            await using var services = AppServices(directory);
            var seed = await SeedShopAsync(services, 0, approve: false, images: 1); // pending: room for 4 more

            var attempts = Enumerable.Range(0, 12).Select(_ => Task.Run(async () =>
            {
                await using var scope = services.CreateAsyncScope();
                return await scope.ServiceProvider.GetRequiredService<UploadShopImageHandler>()
                    .HandleAsync(seed.ShopId, seed.OwnerId, new MemoryStream(PngBytes), Ct);
            }, Ct)).ToArray();
            var results = await Task.WhenAll(attempts).WaitAsync(Bound, Ct);

            Assert.Equal(4, results.Count(r => r.IsSuccess));
            Assert.All(results.Where(r => !r.IsSuccess), r => Assert.Equal("media.limit_reached", r.Error?.Code));
            Assert.Equal(5, await MediaRowsAsync(services, seed.ShopId));
            Assert.Equal(4, StoredObjects(directory)); // exactly the committed uploads have bytes; every refused one was removed
        }
        finally
        {
            RemoveQuietly(directory);
        }
    }

    [Fact]
    public async Task A_shop_over_its_quota_keeps_everything_and_cannot_add_more_until_approved()
    {
        database.SkipIfUnavailable();
        var directory = NewMediaDirectory();
        try
        {
            await using var services = AppServices(directory);
            var seed = await SeedShopAsync(services, 0, approve: false, images: 8); // legacy data: above the pending quota of 5

            await using var scope = services.CreateAsyncScope();
            var refused = await scope.ServiceProvider.GetRequiredService<UploadShopImageHandler>()
                .HandleAsync(seed.ShopId, seed.OwnerId, new MemoryStream(PngBytes), Ct);
            Assert.Equal("media.limit_reached", refused.Error?.Code);
            Assert.Equal(8, await MediaRowsAsync(services, seed.ShopId)); // nothing was deleted

            await using (var approval = services.CreateAsyncScope())
            {
                var db = approval.ServiceProvider.GetRequiredService<AppDbContext>();
                var shop = await db.Shops.Include(s => s.Members).SingleAsync(s => s.Id == seed.ShopId, Ct);
                shop.Approve(DateTimeOffset.UtcNow);
                await db.SaveChangesAsync(Ct);
            }

            await using var afterApproval = services.CreateAsyncScope();
            var accepted = await afterApproval.ServiceProvider.GetRequiredService<UploadShopImageHandler>()
                .HandleAsync(seed.ShopId, seed.OwnerId, new MemoryStream(PngBytes), Ct);
            Assert.True(accepted.IsSuccess);
            Assert.Equal(9, await MediaRowsAsync(services, seed.ShopId));
        }
        finally
        {
            RemoveQuietly(directory);
        }
    }

    // ---- Seller order transitions ----------------------------------------------------------------------

    private static async Task<string> SeedPaidOrderAsync(ServiceProvider services, Seed seed, int productIndex = 0)
    {
        var now = DateTimeOffset.UtcNow;
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var line = new PricedLine(seed.ProductIds[productIndex], seed.ShopId, "Güller", new Money(100m, Azn), 1);
        var quote = OrderPricing.Quote([line], new Money(30m, Azn), _ => CommissionRate.FromBasisPoints(1500)).Orders[0];
        var checkout = Checkout.Start(seed.OwnerId, Guid.NewGuid().ToString("N"), new Money(130m, Azn), now);
        var delivery = new DeliveryDetails("Ayşe Yılmaz", "+905550000000", "Moda Cad. 5", "Kadıköy", "İstanbul", "34710", DateOnly.FromDateTime(DateTime.UtcNow.AddDays(1)), null);
        var order = Order.Place(OrderNumber.Create(now), checkout.Id, seed.OwnerId, "Status Shop", quote, delivery, now);
        order.MarkPaid("REF-1", OrderActor.Administrator, seed.OwnerId, now);
        db.Checkouts.Add(checkout);
        db.Orders.Add(order);
        await db.SaveChangesAsync(Ct);
        return order.OrderNumber;
    }

    private static async Task<(OrderStatus Status, int Stock)> OrderAndStockAsync(ServiceProvider services, string orderNumber, Guid productId)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var status = await db.Orders.AsNoTracking().Where(o => o.OrderNumber == orderNumber).Select(o => o.Status).SingleAsync(Ct);
        var stock = await db.Products.AsNoTracking().Where(p => p.Id == productId).Select(p => p.StockQuantity).SingleAsync(Ct);
        return (status, stock);
    }

    [Theory]
    [InlineData(ShopOrderAction.Accept)]
    [InlineData(ShopOrderAction.Reject)]
    public async Task A_suspension_committed_before_a_seller_order_action_refuses_it_and_changes_nothing(ShopOrderAction action)
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 1);
        var orderNumber = await SeedPaidOrderAsync(services, seed);
        await SuspendAsync(services, seed.ShopId);

        await using var scope = services.CreateAsyncScope();
        var result = await scope.ServiceProvider.GetRequiredService<ShopOrderActionHandler>()
            .HandleAsync(seed.ShopId, seed.OwnerId, orderNumber, action, "Out of flowers", Ct);

        Assert.False(result.IsSuccess);
        Assert.Equal("shop.operation_not_allowed", result.Error.Code);
        Assert.Equal((OrderStatus.Paid, 5), await OrderAndStockAsync(services, orderNumber, seed.ProductIds[0])); // no transition, no stock release
    }

    [Fact]
    public async Task A_suspension_waits_for_an_in_flight_order_rejection_and_is_ordered_after_it()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 1);
        var orderNumber = await SeedPaidOrderAsync(services, seed);
        var before = await ShopStateAsync(services, seed.ShopId);

        // The seller's rejection is authorized and applied (order transition and stock release) but not yet committed.
        await using var seller = services.CreateAsyncScope();
        var operation = await seller.ServiceProvider.GetRequiredService<ShopAccess>()
            .BeginOperationAsync(seed.ShopId, seed.OwnerId, ShopPermission.ManageOrders, ShopOperation.FulfilOrders, Ct);
        Assert.True(operation.IsSuccess);
        await using var scope = operation.Value;
        var order = await seller.ServiceProvider.GetRequiredService<OrderReader>().LoadAsync(orderNumber, Ct);
        await seller.ServiceProvider.GetRequiredService<OrderTransitionRunner>()
            .RunAsync(order!, o => o.Reject("Out of flowers", seed.OwnerId, DateTimeOffset.UtcNow), null, Ct);

        var suspensionPid = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var suspension = Task.Run(() => SuspendAsync(services, seed.ShopId, suspensionPid), Ct);
        await WaitUntilBlockedAsync(await suspensionPid.Task.WaitAsync(Bound, Ct));
        Assert.False(suspension.IsCompleted);
        Assert.Equal((OrderStatus.Paid, 5), await OrderAndStockAsync(services, orderNumber, seed.ProductIds[0])); // nothing visible before the commit

        await scope.CommitAsync(Ct);
        await suspension.WaitAsync(Bound, Ct);

        // The rejection is ordered before the suspension: order and stock moved together, and only the suspension touched the shop row.
        Assert.Equal((OrderStatus.Rejected, 6), await OrderAndStockAsync(services, orderNumber, seed.ProductIds[0]));
        var after = await ShopStateAsync(services, seed.ShopId);
        Assert.Equal(ShopStatus.Suspended, after.Status);
        Assert.Equal(before.Version + 1, after.Version);

        // The next seller action is refused.
        var second = await SeedPaidOrderAsync(services, seed);
        await using var next = services.CreateAsyncScope();
        var late = await next.ServiceProvider.GetRequiredService<ShopOrderActionHandler>()
            .HandleAsync(seed.ShopId, seed.OwnerId, second, ShopOrderAction.Accept, null, Ct);
        Assert.Equal("shop.operation_not_allowed", late.Error?.Code);
    }

    [Fact]
    public async Task A_seller_order_rejection_a_checkout_reservation_and_a_waiting_suspension_never_deadlock()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var seed = await SeedShopAsync(services, 1);
        var productId = seed.ProductIds[0];
        var orderNumber = await SeedPaidOrderAsync(services, seed);

        // A (seller) holds the shared shop lock; C (checkout) holds the product row and the shared shop lock.
        await using var seller = services.CreateAsyncScope();
        var sellerDb = seller.ServiceProvider.GetRequiredService<AppDbContext>();
        var sellerPid = await PostgresSessions.PinSessionAsync(sellerDb, Ct);
        var operation = await seller.ServiceProvider.GetRequiredService<ShopAccess>()
            .BeginOperationAsync(seed.ShopId, seed.OwnerId, ShopPermission.ManageOrders, ShopOperation.FulfilOrders, Ct);
        Assert.True(operation.IsSuccess);
        await using var sellerScope = operation.Value;
        var order = await seller.ServiceProvider.GetRequiredService<OrderReader>().LoadAsync(orderNumber, Ct);

        await using var checkout = services.CreateAsyncScope();
        var checkoutDb = checkout.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var checkoutTx = await checkoutDb.Database.BeginTransactionAsync(Ct);
        Assert.Equal(StockReservation.Reserved, await checkout.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(productId, 1, 100m, Ct));

        // B (suspension) waits for the shared shop lock.
        var suspensionPid = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var suspension = Task.Run(() => SuspendAsync(services, seed.ShopId, suspensionPid), Ct);
        await WaitUntilBlockedAsync(await suspensionPid.Task.WaitAsync(Bound, Ct));

        // A rejects the order: its stock release waits for C's product row lock (C never waits for A or B).
        var rejection = Task.Run(() => seller.ServiceProvider.GetRequiredService<OrderTransitionRunner>()
            .RunAsync(order!, o => o.Reject("Out of flowers", seed.OwnerId, DateTimeOffset.UtcNow), null, Ct), Ct);
        await WaitUntilBlockedAsync(sellerPid);

        try
        {
            await checkoutTx.CommitAsync(Ct);
            await rejection.WaitAsync(Bound, Ct);
            await sellerScope.CommitAsync(Ct);
            await suspension.WaitAsync(Bound, Ct);
        }
        finally
        {
            await SwallowAsync(() => checkoutTx.RollbackAsync(Ct));
            await SwallowAsync(async () => await sellerScope.DisposeAsync());
            foreach (var task in new[] { rejection, suspension })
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

        Assert.Equal((OrderStatus.Rejected, 5), await OrderAndStockAsync(services, orderNumber, productId)); // 5 - 1 reserved + 1 released
        Assert.Equal(ShopStatus.Suspended, (await ShopStateAsync(services, seed.ShopId)).Status);
    }
}
