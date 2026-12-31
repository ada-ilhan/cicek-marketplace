using Cicek.Application;
using Cicek.Application.Abstractions.Persistence;
using Cicek.Application.Carts;
using Cicek.Application.Common;
using Cicek.Application.Ordering;
using Cicek.Domain.Catalog;
using Cicek.Domain.Ordering;
using Cicek.Domain.Shops;
using Cicek.Infrastructure.Identity;
using Cicek.Infrastructure.Persistence;
using Cicek.SharedKernel.Monetary;
using Cicek.SharedKernel.Results;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Time.Testing;
using Npgsql;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>
/// Checkout races on real PostgreSQL, each forced into one exact interleaving with independent sessions: a test stops a
/// checkout at a known point (a gate in the stock port, or a row lock held by another session), proves who is blocked
/// from <c>pg_locks</c>, and only then lets the others continue. Nothing here decides an outcome with a sleep; the 15 s
/// bound only turns a hang into a failure.
/// </summary>
[Collection(PostgresCollection.Name)]
public sealed class CheckoutRaceTests(PostgresTestDatabase database)
{
    private static readonly Guid RosesCategory = new("0199d6a0-0000-7000-8000-000000000011");
    private static readonly Currency Azn = Currency.FromCode("AZN");
    private static readonly TimeSpan Bound = PostgresSessions.Bound;

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    /// <summary>
    /// Used in the finally block of a test that parks checkouts on gates: after the gates are opened it waits (bounded) for the
    /// checkouts to end, so a failing assertion never leaves a request blocked on a lock while its scope is disposed. A regression
    /// then fails the test promptly instead of hanging the cleanup.
    /// </summary>
    private static async Task DrainAsync(params Task?[] checkouts)
    {
        foreach (var checkout in checkouts)
        {
            if (checkout is null)
            {
                continue;
            }

            try
            {
                await checkout.WaitAsync(Bound);
            }
            catch (Exception)
            {
                // The body's own failure is the one worth reporting; this only makes sure nothing is left running.
            }
        }
    }

    private ServiceProvider AppServices(TimeProvider clock) =>
        PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration(), services =>
        {
            services.AddSingleton(clock);
            services.AddApplication();
            services.AddOptions<MarketplaceOptions>();
        });

    /// <summary>Products are returned in the order the checkout locks them (ascending id).</summary>
    private sealed record Seeded(Guid[] Products, Guid[] Customers);

    private static async Task<Seeded> SeedAsync(ServiceProvider services, TimeProvider clock, int products, int stock, int customers)
    {
        var now = clock.GetUtcNow();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var owner = new AppUser { UserName = $"owner.{Guid.NewGuid():N}", Email = "o@example.com", CreatedAt = now };
        var buyers = Enumerable.Range(0, customers)
            .Select(_ => new AppUser { UserName = $"customer.{Guid.NewGuid():N}", Email = "c@example.com", CreatedAt = now })
            .ToArray();
        db.Users.Add(owner);
        db.Users.AddRange(buyers);
        var shop = Shop.Apply(owner.Id, $"checkout-{Guid.NewGuid():N}"[..30], new ShopProfile("Checkout Shop", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", ""), now);
        shop.Approve(now);
        db.Shops.Add(shop);
        var category = await db.Categories.SingleAsync(c => c.Id == RosesCategory, Ct);
        var created = Enumerable.Range(0, products)
            .Select(i => Product.Create(shop.Id, category, $"Güller {i}", "", new Money(100m, Azn), stock, now))
            .ToArray();
        db.Products.AddRange(created);
        await db.SaveChangesAsync(Ct);
        return new Seeded([.. created.Select(p => p.Id).Order()], [.. buyers.Select(b => b.Id)]);
    }

    /// <summary>Fills the cart in the given order; the clock advances so every line has its own, ordered, AddedAt.</summary>
    private static async Task FillCartAsync(ServiceProvider services, FakeTimeProvider clock, Guid customerId, params Guid[] productsInOrder)
    {
        await using var scope = services.CreateAsyncScope();
        var setItem = scope.ServiceProvider.GetRequiredService<SetCartItemHandler>();
        foreach (var productId in productsInOrder)
        {
            clock.Advance(TimeSpan.FromSeconds(1));
            Assert.True((await setItem.HandleAsync(customerId, productId, 1, Ct)).IsSuccess);
        }
    }

    /// <summary>One checkout request with its own scope, database session (pinned, so its pid is known) and gateable stock port.</summary>
    private sealed class Buyer(AsyncServiceScope scope, GatingStock stock, PlaceCheckoutHandler handler, CartPricer pricer, CheckoutRequest request, int pid, AppDbContext db)
        : IAsyncDisposable
    {
        public AppDbContext Db { get; } = db;

        public GatingStock Stock { get; } = stock;

        public CartPricer Pricer { get; } = pricer;

        public int Pid { get; } = pid;

        public Task<Result<CheckoutResultDto>> CheckoutAsync(Guid customerId, string key, CancellationToken? token = null) =>
            Task.Run(() => handler.HandleAsync(customerId, key, request, token ?? Ct), Ct);

        public ValueTask DisposeAsync() => scope.DisposeAsync();
    }

    private static async Task<Buyer> NewBuyerAsync(ServiceProvider services, TimeProvider clock, TimeSpan? lockTimeout = null)
    {
        var scope = services.CreateAsyncScope();
        var provider = scope.ServiceProvider;
        var db = provider.GetRequiredService<AppDbContext>();
        var pid = await PostgresSessions.PinSessionAsync(db, Ct);
        var stock = new GatingStock(provider.GetRequiredService<IProductStock>());
        var pricer = provider.GetRequiredService<CartPricer>();
        var calendar = provider.GetRequiredService<MarketCalendar>();
        var handler = new PlaceCheckoutHandler(
            provider.GetRequiredService<IAppDbContext>(), stock,
            lockTimeout is { } bound ? new CartLock(db) { LockTimeout = bound } : provider.GetRequiredService<ICartLock>(), pricer, calendar,
            provider.GetRequiredService<IDatabaseErrorClassifier>(), clock, NullLogger<PlaceCheckoutHandler>.Instance);
        var request = new CheckoutRequest("Ayşe", "+905550000000", "Moda Cad. 5", "Kadıköy", "İstanbul", "34710", calendar.Today.AddDays(1), null);
        return new Buyer(scope, stock, handler, pricer, request, pid, db);
    }

    private static (Task AtGate, TaskCompletionSource Release) PauseBeforeReserve(GatingStock stock)
    {
        var atGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        stock.BeforeReserve = async _ =>
        {
            atGate.TrySetResult();
            await release.Task.WaitAsync(Bound, Ct);
        };
        return (atGate.Task, release);
    }

    private static async Task<int> StockOfAsync(ServiceProvider services, Guid productId)
    {
        await using var scope = services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<AppDbContext>().Products.AsNoTracking()
            .Where(p => p.Id == productId).Select(p => p.StockQuantity).SingleAsync(Ct);
    }

    private static async Task<(int Checkouts, int Orders, int CartItems)> CountsAsync(ServiceProvider services, Guid customerId)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        return (
            await db.Checkouts.CountAsync(c => c.CustomerId == customerId, Ct),
            await db.Orders.CountAsync(o => o.CustomerId == customerId, Ct),
            await db.Carts.Where(c => c.CustomerId == customerId).SelectMany(c => c.Items).CountAsync(Ct));
    }

    /// <summary>
    /// Starts a checkout that pauses right before its first reservation, i.e. after it took the cart lock and re-read the cart.
    /// Returns the buyer, its task and the release.
    /// </summary>
    private static async Task<(Buyer Buyer, Task<Result<CheckoutResultDto>> Task, TaskCompletionSource Release)> StartPausedCheckoutAsync(
        ServiceProvider services, FakeTimeProvider clock, Guid customerId, string key)
    {
        var buyer = await NewBuyerAsync(services, clock);
        var (atGate, release) = PauseBeforeReserve(buyer.Stock);
        var task = buyer.CheckoutAsync(customerId, key);
        // If the checkout ends before it reaches the gate, say how, instead of timing out without a reason.
        if (await Task.WhenAny(atGate, task).WaitAsync(Bound, Ct) == task)
        {
            var early = await task;
            await buyer.DisposeAsync();
            Assert.Fail($"The checkout ended before reaching its first reservation: {early.Error?.Code ?? "success"}");
        }

        return (buyer, task, release);
    }

    [Theory]
    [InlineData(10, 9)]
    [InlineData(1, 0)] // the winner took the last unit: the loser must replay, not report "insufficient stock"
    public async Task Same_key_checkouts_create_one_order_and_the_one_that_waited_for_the_cart_lock_replays_it(int stock, int finalStock)
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);
        var key = Guid.NewGuid().ToString();
        var (a, aTask, releaseA) = await StartPausedCheckoutAsync(services, clock, customerId, key);
        await using var _ = a;
        await using var b = await NewBuyerAsync(services, clock);
        Task<Result<CheckoutResultDto>>? bTask = null;
        try
        {
            bTask = b.CheckoutAsync(customerId, key); // found no checkout for the key yet; queues on A's cart lock
            await database.WaitUntilBlockedAsync(b.Pid, Ct);
            Assert.False(bTask.IsCompleted);

            releaseA.SetResult();
            var aResult = await aTask.WaitAsync(Bound, Ct);
            var bResult = await bTask.WaitAsync(Bound, Ct);

            Assert.True(aResult.IsSuccess, aResult.Error?.Code);
            Assert.True(bResult.IsSuccess, bResult.Error?.Code);
            Assert.False(aResult.Value.Replayed);
            Assert.True(bResult.Value.Replayed);
            Assert.Equal(aResult.Value.CheckoutId, bResult.Value.CheckoutId);
            Assert.Equal(aResult.Value.Orders.Select(o => o.OrderNumber), bResult.Value.Orders.Select(o => o.OrderNumber));
            Assert.Empty(b.Stock.Reservations); // the cart was consumed before B got to reserve anything
            Assert.Equal(finalStock, await StockOfAsync(services, productId));
            Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
        }
        finally
        {
            releaseA.TrySetResult();
            await DrainAsync(aTask, bTask);
        }
    }

    [Fact]
    public async Task A_second_checkout_of_one_cart_under_another_key_waits_for_the_first_and_is_told_the_cart_changed()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 1, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);
        var (a, aTask, releaseA) = await StartPausedCheckoutAsync(services, clock, customerId, Guid.NewGuid().ToString());
        await using var _ = a;
        await using var b = await NewBuyerAsync(services, clock);
        Task<Result<CheckoutResultDto>>? bTask = null;
        try
        {
            bTask = b.CheckoutAsync(customerId, Guid.NewGuid().ToString()); // two tabs, two keys, one cart
            await database.WaitUntilBlockedAsync(b.Pid, Ct);

            releaseA.SetResult();
            var aResult = await aTask.WaitAsync(Bound, Ct);
            var bResult = await bTask.WaitAsync(Bound, Ct);

            Assert.True(aResult.IsSuccess, aResult.Error?.Code);
            // Not "insufficient stock", although A took the last unit: B never got to reserve, it saw the cart already consumed.
            Assert.Equal("checkout.cart_changed", bResult.Error?.Code);
            Assert.Empty(b.Stock.Reservations);
            Assert.Equal(0, await StockOfAsync(services, productId));
            Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
        }
        finally
        {
            releaseA.TrySetResult();
            await DrainAsync(aTask, bTask);
        }
    }

    public enum CartEdit
    {
        QuantityChanged,
        ProductAdded,
        ProductRemoved,
        CartCleared,
    }

    /// <summary>The database stores microseconds. A clock reading with finer ticks would differ from what a cart row reads back, which
    /// would make a "same instant" edit look like a changed timestamp for a reason that has nothing to do with the code under test.</summary>
    private static DateTimeOffset MicrosecondAlignedNow()
    {
        var now = DateTimeOffset.UtcNow;
        return new DateTimeOffset(now.Ticks - (now.Ticks % 10), TimeSpan.Zero);
    }

    private static async Task<(Guid ProductId, int Quantity)[]> CartContentAsync(ServiceProvider services, Guid customerId)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var items = await db.Carts.AsNoTracking().Where(c => c.CustomerId == customerId).SelectMany(c => c.Items)
            .Select(i => new { i.ProductId, i.Quantity }).ToListAsync(Ct);
        return [.. items.OrderBy(i => i.ProductId).Select(i => (i.ProductId, i.Quantity))];
    }

    private static void ApplyEdit(Cicek.Domain.Carts.Cart cart, CartEdit edit, Guid first, Guid second, DateTimeOffset now)
    {
        switch (edit)
        {
            case CartEdit.QuantityChanged:
                cart.SetQuantity(first, 3, now);
                break;
            case CartEdit.ProductAdded:
                cart.SetQuantity(second, 1, now);
                break;
            case CartEdit.ProductRemoved:
                cart.Remove(first, now);
                break;
            default:
                cart.Clear(now);
                break;
        }
    }

    /// <summary>
    /// A cart edit commits after the checkout priced the cart but before it took the cart lock (the edit's own session holds the
    /// lock meanwhile). The checkout must see the edit and refuse as a whole, reserving nothing, and the edit must survive. The
    /// clock is NOT advanced for the edit, so the outcome cannot depend on the cart's timestamp happening to change.
    /// </summary>
    [Theory]
    [InlineData(CartEdit.QuantityChanged)]
    [InlineData(CartEdit.ProductAdded)]
    [InlineData(CartEdit.ProductRemoved)]
    [InlineData(CartEdit.CartCleared)]
    public async Task A_cart_edit_committed_before_the_checkout_takes_the_cart_lock_refuses_the_checkout_and_is_kept(CartEdit edit)
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(MicrosecondAlignedNow());
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 10, customers: 1);
        var (first, second, customerId) = (seeded.Products[0], seeded.Products[1], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, first);

        // The editing session takes the cart lock and keeps it while the checkout starts.
        await using var editScope = services.CreateAsyncScope();
        var editDb = editScope.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var editTransaction = await editDb.Database.BeginTransactionAsync(Ct);
        await editScope.ServiceProvider.GetRequiredService<ICartLock>().AcquireAsync(customerId, Ct);
        var cart = await editDb.Carts.Include(c => c.Items).SingleAsync(c => c.CustomerId == customerId, Ct);

        await using var a = await NewBuyerAsync(services, clock);
        var editCommitted = false;
        Task<Result<CheckoutResultDto>>? aTask = null;
        try
        {
            aTask = a.CheckoutAsync(customerId, Guid.NewGuid().ToString()); // prices the old cart, then waits for the cart lock
            await database.WaitUntilBlockedAsync(a.Pid, Ct);

            ApplyEdit(cart, edit, first, second, clock.GetUtcNow());
            await ((IAppDbContext)editDb).SaveChangesAsync(Ct);
            await editTransaction.CommitAsync(Ct);
            editCommitted = true;

            var result = await aTask.WaitAsync(Bound, Ct);

            Assert.Equal("checkout.cart_changed", result.Error?.Code);
            Assert.Empty(a.Stock.Reservations);
            Assert.Equal(10, await StockOfAsync(services, first));
            var counts = await CountsAsync(services, customerId);
            Assert.Equal((0, 0), (counts.Checkouts, counts.Orders));
            (Guid ProductId, int Quantity)[] expected = edit switch
            {
                CartEdit.QuantityChanged => [(first, 3)],
                CartEdit.ProductAdded => [(first, 1), (second, 1)],
                _ => [],
            };
            Assert.Equal(expected, await CartContentAsync(services, customerId));
        }
        finally
        {
            if (!editCommitted)
            {
                await editTransaction.RollbackAsync(CancellationToken.None); // only if the edit did not get as far as its commit
            }

            await DrainAsync(aTask);
        }
    }

    /// <summary>
    /// A cart edit arrives while the checkout is running (it holds the cart lock). The edit waits, then applies to what the
    /// checkout left: the order was placed from the cart the customer confirmed, and the edit is neither lost nor merged into it.
    /// </summary>
    [Theory]
    [InlineData(CartEdit.QuantityChanged, null)]
    [InlineData(CartEdit.ProductAdded, null)]
    [InlineData(CartEdit.ProductRemoved, "cart.item_not_found")]
    [InlineData(CartEdit.CartCleared, null)]
    public async Task A_cart_edit_that_arrives_during_a_checkout_waits_for_it_and_applies_to_the_cart_that_is_left(CartEdit edit, string? editError)
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(MicrosecondAlignedNow());
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 10, customers: 1);
        var (first, second, customerId) = (seeded.Products[0], seeded.Products[1], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, first);
        var (a, aTask, releaseA) = await StartPausedCheckoutAsync(services, clock, customerId, Guid.NewGuid().ToString());
        await using var _ = a;

        await using var editScope = services.CreateAsyncScope();
        var provider = editScope.ServiceProvider;
        var editPid = await PostgresSessions.PinSessionAsync(provider.GetRequiredService<AppDbContext>(), Ct);
        Task<Result<CartDto>>? editTask = null;
        try
        {
            editTask = Task.Run(
                async () => edit switch
                {
                    CartEdit.QuantityChanged => await provider.GetRequiredService<SetCartItemHandler>().HandleAsync(customerId, first, 3, Ct),
                    CartEdit.ProductAdded => await provider.GetRequiredService<SetCartItemHandler>().HandleAsync(customerId, second, 1, Ct),
                    CartEdit.ProductRemoved => await provider.GetRequiredService<RemoveCartItemHandler>().HandleAsync(customerId, first, Ct),
                    _ => await ClearAsync(provider, customerId),
                },
                Ct);
            await database.WaitUntilBlockedAsync(editPid, Ct); // the edit queues behind the checkout's cart lock
            Assert.False(editTask.IsCompleted);

            releaseA.SetResult();
            var order = await aTask.WaitAsync(Bound, Ct);
            var editResult = await editTask.WaitAsync(Bound, Ct);

            Assert.True(order.IsSuccess, order.Error?.Code);
            Assert.Equal(9, await StockOfAsync(services, first));
            Assert.Equal(editError, editResult.Error?.Code);
            var counts = await CountsAsync(services, customerId);
            Assert.Equal((1, 1), (counts.Checkouts, counts.Orders));
            (Guid ProductId, int Quantity)[] expected = edit switch
            {
                CartEdit.QuantityChanged => [(first, 3)],
                CartEdit.ProductAdded => [(second, 1)],
                _ => [],
            };
            Assert.Equal(expected, await CartContentAsync(services, customerId));
        }
        finally
        {
            releaseA.TrySetResult();
            await DrainAsync(aTask, editTask);
        }
    }

    private static async Task<Result<CartDto>> ClearAsync(IServiceProvider provider, Guid customerId)
    {
        await provider.GetRequiredService<ClearCartHandler>().HandleAsync(customerId, Ct);
        return provider.GetRequiredService<CartPricer>().ToDto(await provider.GetRequiredService<CartPricer>().LoadLinesAsync(customerId, Ct));
    }

    [Theory]
    [InlineData(CartEdit.QuantityChanged)]
    [InlineData(CartEdit.ProductAdded)] // only the cart row's version can stop this one: it touches no row the checkout consumed
    public async Task A_cart_edit_prepared_before_a_checkout_committed_is_refused_instead_of_resurrecting_the_consumed_cart(CartEdit edit)
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(MicrosecondAlignedNow());
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 10, customers: 1);
        var (productId, second, customerId) = (seeded.Products[0], seeded.Products[1], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);

        // A writer that did not take the cart lock (it loaded the cart as it was, the checkout committed, then it saves) still
        // cannot write: the row version of the cart and the consumed rows stop it.
        await using var editScope = services.CreateAsyncScope();
        var editDb = editScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var cart = await editDb.Carts.Include(c => c.Items).SingleAsync(c => c.CustomerId == customerId, Ct);

        await using (var buyer = await NewBuyerAsync(services, clock))
        {
            Assert.True((await buyer.CheckoutAsync(customerId, Guid.NewGuid().ToString())).IsSuccess);
        }

        ApplyEdit(cart, edit, productId, second, clock.GetUtcNow()); // same clock reading as the last cart write
        await Assert.ThrowsAsync<ConcurrencyConflictException>(() => ((IAppDbContext)editDb).SaveChangesAsync(Ct));
        Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
        Assert.Empty(await CartContentAsync(services, customerId));
    }

    [Fact]
    public async Task A_cart_edit_by_an_unrelated_customer_does_not_wait_for_a_checkout()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 2);
        var (productId, buyerId, otherId) = (seeded.Products[0], seeded.Customers[0], seeded.Customers[1]);
        await FillCartAsync(services, clock, buyerId, productId);
        await FillCartAsync(services, clock, otherId, productId);
        var (a, aTask, releaseA) = await StartPausedCheckoutAsync(services, clock, buyerId, Guid.NewGuid().ToString());
        await using var _ = a;
        try
        {
            await using (var scope = services.CreateAsyncScope())
            {
                // Completes while the other customer's checkout holds its own cart lock.
                Assert.True((await scope.ServiceProvider.GetRequiredService<SetCartItemHandler>().HandleAsync(otherId, productId, 5, Ct).WaitAsync(Bound, Ct)).IsSuccess);
            }

            releaseA.SetResult();
            var result = await aTask.WaitAsync(Bound, Ct);

            Assert.True(result.IsSuccess, result.Error?.Code);
            Assert.Equal(9, await StockOfAsync(services, productId));
            Assert.Equal((1, 1, 0), await CountsAsync(services, buyerId));
            Assert.Equal([(productId, 5)], await CartContentAsync(services, otherId));
        }
        finally
        {
            releaseA.TrySetResult();
            await DrainAsync(aTask);
        }
    }

    [Fact]
    public async Task A_same_key_checkout_queues_behind_the_cart_lock_of_the_first_even_while_the_first_holds_its_stock_row()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);
        await using var a = await NewBuyerAsync(services, clock);
        await using var b = await NewBuyerAsync(services, clock);
        var key = Guid.NewGuid().ToString();

        var aHolds = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseA = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        a.Stock.AfterReserve = async (_, _) =>
        {
            aHolds.TrySetResult(); // the stock row is now locked by A's open transaction, next to its cart lock
            await releaseA.Task.WaitAsync(Bound, Ct);
        };
        Task<Result<CheckoutResultDto>>? aTask = null;
        Task<Result<CheckoutResultDto>>? bTask = null;
        try
        {
            aTask = a.CheckoutAsync(customerId, key);
            await aHolds.Task.WaitAsync(Bound, Ct);

            bTask = b.CheckoutAsync(customerId, key); // finds no checkout yet (A has not committed) and queues on the cart
            await database.WaitUntilBlockedAsync(b.Pid, Ct);
            Assert.False(bTask.IsCompleted);

            releaseA.SetResult();
            var aResult = await aTask.WaitAsync(Bound, Ct);
            var bResult = await bTask.WaitAsync(Bound, Ct);

            Assert.False(aResult.Value.Replayed);
            Assert.True(bResult.Value.Replayed);
            Assert.Equal(aResult.Value.CheckoutId, bResult.Value.CheckoutId);
            Assert.Empty(b.Stock.Reservations);
            Assert.Equal(9, await StockOfAsync(services, productId));
            Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
        }
        finally
        {
            releaseA.TrySetResult();
            await DrainAsync(aTask, bTask);
        }
    }
    /// <summary>A session that holds one customer's cart lock (a checkout or edit in progress) until it is released or disposed.</summary>
    private sealed class CartLockHolder(AsyncServiceScope scope, Microsoft.EntityFrameworkCore.Storage.IDbContextTransaction transaction) : IAsyncDisposable
    {
        public Task ReleaseAsync() => transaction.CommitAsync(Ct);

        public async ValueTask DisposeAsync()
        {
            await transaction.DisposeAsync();
            await scope.DisposeAsync();
        }
    }

    private static async Task<CartLockHolder> HoldCartLockAsync(ServiceProvider services, Guid customerId)
    {
        var scope = services.CreateAsyncScope();
        var transaction = await scope.ServiceProvider.GetRequiredService<AppDbContext>().Database.BeginTransactionAsync(Ct);
        await scope.ServiceProvider.GetRequiredService<ICartLock>().AcquireAsync(customerId, Ct);
        return new CartLockHolder(scope, transaction);
    }

    private static async Task<string> LockTimeoutSettingAsync(AppDbContext db) =>
        (await db.Database.SqlQueryRaw<string>("SELECT current_setting('lock_timeout') AS \"Value\"").ToListAsync(Ct)).Single();

    private static IEnumerable<Exception> InnerChain(Exception exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            yield return current;
        }
    }

    private static DatabaseFailureKind? Classify(ServiceProvider services, Exception exception)
    {
        using var scope = services.CreateScope();
        return scope.ServiceProvider.GetRequiredService<IDatabaseErrorClassifier>().Classify(exception)?.Kind;
    }

    [Fact]
    public async Task A_checkout_that_waits_longer_than_the_lock_timeout_fails_as_transient_contention_changes_nothing_and_the_next_one_succeeds()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);
        var key = Guid.NewGuid().ToString();

        await using var holder = await HoldCartLockAsync(services, customerId);
        await using var a = await NewBuyerAsync(services, clock, TimeSpan.FromMilliseconds(300));
        var settingBefore = await LockTimeoutSettingAsync(a.Db);

        var failure = await Assert.ThrowsAsync<PostgresException>(() => a.CheckoutAsync(customerId, key).WaitAsync(Bound, Ct));

        Assert.Equal("55P03", failure.SqlState);
        Assert.Equal(DatabaseFailureKind.TransientContention, Classify(services, failure)); // 503 "busy": no order, nothing retried
        Assert.Empty(a.Stock.Reservations);
        Assert.Equal(10, await StockOfAsync(services, productId));
        Assert.Equal((0, 0, 1), await CountsAsync(services, customerId));
        Assert.Equal(settingBefore, await LockTimeoutSettingAsync(a.Db)); // the transaction-local timeout did not stay on the pooled connection

        // The holder is still there and is not disturbed; once it is done the same customer can check out with the same key.
        await holder.ReleaseAsync();
        await using var b = await NewBuyerAsync(services, clock);
        var retry = await b.CheckoutAsync(customerId, key).WaitAsync(Bound, Ct);
        Assert.True(retry.IsSuccess, retry.Error?.Code);
        Assert.False(retry.Value.Replayed);
        Assert.Equal(9, await StockOfAsync(services, productId));
        Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
    }

    [Fact]
    public async Task A_cart_edit_that_waits_longer_than_the_lock_timeout_fails_as_transient_contention_and_the_same_edit_succeeds_afterwards()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);

        await using var holder = await HoldCartLockAsync(services, customerId);
        await using var scope = services.CreateAsyncScope();
        var provider = scope.ServiceProvider;
        var db = provider.GetRequiredService<AppDbContext>();
        var edit = new SetCartItemHandler(
            db, new CartLock(db) { LockTimeout = TimeSpan.FromMilliseconds(300) }, provider.GetRequiredService<CartPricer>(), clock,
            provider.GetRequiredService<IDatabaseErrorClassifier>());

        var failure = await Assert.ThrowsAsync<PostgresException>(() => edit.HandleAsync(customerId, productId, 3, Ct).WaitAsync(Bound, Ct));

        Assert.Equal("55P03", failure.SqlState);
        Assert.Equal(DatabaseFailureKind.TransientContention, Classify(services, failure));
        Assert.Equal([(productId, 1)], await CartContentAsync(services, customerId)); // not changed

        await holder.ReleaseAsync();
        db.ChangeTracker.Clear();
        Assert.True((await edit.HandleAsync(customerId, productId, 3, Ct).WaitAsync(Bound, Ct)).IsSuccess);
        Assert.Equal([(productId, 3)], await CartContentAsync(services, customerId));
    }

    [Fact]
    public async Task A_checkout_cancelled_while_it_waits_for_the_cart_lock_changes_nothing_and_leaves_the_lock_to_the_next_one()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);

        await using var holder = await HoldCartLockAsync(services, customerId);
        await using var a = await NewBuyerAsync(services, clock);
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        var aTask = a.CheckoutAsync(customerId, Guid.NewGuid().ToString(), cancellation.Token);
        await database.WaitUntilBlockedAsync(a.Pid, Ct);

        await cancellation.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => aTask.WaitAsync(Bound, Ct));
        Assert.Equal("0", await LockTimeoutSettingAsync(a.Db)); // the cancelled session is still usable and kept no transaction-local setting

        Assert.Empty(a.Stock.Reservations);
        Assert.Equal(10, await StockOfAsync(services, productId));
        Assert.Equal((0, 0, 1), await CountsAsync(services, customerId));

        await holder.ReleaseAsync();
        await using var b = await NewBuyerAsync(services, clock);
        Assert.True((await b.CheckoutAsync(customerId, Guid.NewGuid().ToString()).WaitAsync(Bound, Ct)).IsSuccess);
        Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
    }

    [Fact]
    public async Task A_same_key_checkout_that_waited_behind_a_failing_one_runs_its_own_attempt_and_the_key_stays_usable()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);
        var key = Guid.NewGuid().ToString();
        var (a, aTask, releaseA) = await StartPausedCheckoutAsync(services, clock, customerId, key);
        await using var _ = a;
        await using var b = await NewBuyerAsync(services, clock);
        Task<Result<CheckoutResultDto>>? bTask = null;
        try
        {
            bTask = b.CheckoutAsync(customerId, key);
            await database.WaitUntilBlockedAsync(b.Pid, Ct);
            await CompeteForAsync(services, clock, productId, LaterLineFailure.PriceChanged); // the price moves while both wait

            releaseA.SetResult();
            var aResult = await aTask.WaitAsync(Bound, Ct);
            var bResult = await bTask.WaitAsync(Bound, Ct);

            Assert.Equal("checkout.price_changed", aResult.Error?.Code);
            Assert.Equal("checkout.price_changed", bResult.Error?.Code); // its own attempt, not a replay of a checkout that never existed
            Assert.Equal(StockReservation.PriceChanged, Assert.Single(b.Stock.Reservations).Result);
            Assert.Equal(10, await StockOfAsync(services, productId));
            Assert.Equal((0, 0, 1), await CountsAsync(services, customerId));

            // Nothing was poisoned: the lock is free and the same key places the order at the new price.
            await using var c = await NewBuyerAsync(services, clock);
            var retry = await c.CheckoutAsync(customerId, key).WaitAsync(Bound, Ct);
            Assert.True(retry.IsSuccess, retry.Error?.Code);
            Assert.False(retry.Value.Replayed);
            Assert.Equal(9, await StockOfAsync(services, productId));
            Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
        }
        finally
        {
            releaseA.TrySetResult();
            await DrainAsync(aTask, bTask);
        }
    }

    [Fact]
    public async Task A_failure_after_every_reservation_rolls_all_of_them_back_and_the_same_key_then_succeeds()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 10, customers: 1);
        var (first, last, customerId) = (seeded.Products[0], seeded.Products[1], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, first, last);
        var key = Guid.NewGuid().ToString();
        await using var a = await NewBuyerAsync(services, clock);
        a.Stock.AfterReserve = (productId, _) =>
            productId == last ? throw new InvalidOperationException("simulated failure after the last reservation") : Task.CompletedTask;

        await Assert.ThrowsAsync<InvalidOperationException>(() => a.CheckoutAsync(customerId, key).WaitAsync(Bound, Ct));

        Assert.Equal([(first, StockReservation.Reserved), (last, StockReservation.Reserved)], a.Stock.Reservations);
        Assert.Equal(10, await StockOfAsync(services, first));
        Assert.Equal(10, await StockOfAsync(services, last));
        Assert.Equal((0, 0, 2), await CountsAsync(services, customerId));

        await using var b = await NewBuyerAsync(services, clock);
        var retry = await b.CheckoutAsync(customerId, key).WaitAsync(Bound, Ct); // the lock and the product rows were released
        Assert.True(retry.IsSuccess, retry.Error?.Code);
        Assert.Equal(9, await StockOfAsync(services, first));
        Assert.Equal(9, await StockOfAsync(services, last));
        Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
    }

    [Fact]
    public async Task Concurrent_edits_of_one_cart_are_applied_one_after_the_other_and_none_is_lost()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(MicrosecondAlignedNow());
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 10, customers: 1);
        var (first, second, customerId) = (seeded.Products[0], seeded.Products[1], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, first);

        async Task<(AsyncServiceScope Scope, int Pid)> PinnedAsync()
        {
            var scope = services.CreateAsyncScope();
            return (scope, await PostgresSessions.PinSessionAsync(scope.ServiceProvider.GetRequiredService<AppDbContext>(), Ct));
        }

        var (scope1, pid1) = await PinnedAsync();
        var (scope2, pid2) = await PinnedAsync();
        var (scope3, pid3) = await PinnedAsync();
        await using var s1 = scope1;
        await using var s2 = scope2;
        await using var s3 = scope3;
        await using var holder = await HoldCartLockAsync(services, customerId);

        Task<Result<CartDto>>[] edits = [];
        try
        {
            edits =
            [
                Task.Run(() => scope1.ServiceProvider.GetRequiredService<SetCartItemHandler>().HandleAsync(customerId, first, 3, Ct), Ct),
            Task.Run(() => scope2.ServiceProvider.GetRequiredService<SetCartItemHandler>().HandleAsync(customerId, first, 5, Ct), Ct),
            Task.Run(() => scope3.ServiceProvider.GetRequiredService<SetCartItemHandler>().HandleAsync(customerId, second, 2, Ct), Ct),
        ];
            await database.WaitUntilBlockedAsync([pid1, pid2, pid3], Ct); // all three queue on the one cart lock
            await holder.ReleaseAsync();
            var results = await Task.WhenAll(edits).WaitAsync(Bound, Ct);

            Assert.All(results, r => Assert.True(r.IsSuccess, r.Error?.Code)); // no conflict, no duplicate line
            var content = await CartContentAsync(services, customerId);
            Assert.Equal([first, second], content.Select(i => i.ProductId));
            Assert.Contains(content[0].Quantity, new[] { 3, 5 }); // whichever was applied last
            Assert.Equal(2, content[1].Quantity);
        }
        finally
        {
            try
            {
                await holder.ReleaseAsync(); // already released on the success path
            }
            catch (InvalidOperationException)
            {
            }

            await DrainAsync(edits);
        }
    }

    [Fact]
    public async Task A_lock_wait_that_expires_on_a_later_product_line_rolls_back_the_earlier_reservation_and_the_same_key_then_succeeds()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 10, customers: 1);
        var (first, last, customerId) = (seeded.Products[0], seeded.Products[1], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, first, last);
        var key = Guid.NewGuid().ToString();
        var (holder, holding) = await database.HoldProductLockAsync(last, 0, Ct); // another session keeps the last product row locked
        await using var _ = holder;
        await using var a = await NewBuyerAsync(services, clock, TimeSpan.FromMilliseconds(300)); // the same lock_timeout bounds the product waits

        // EF wraps a lock timeout raised by a set-based update in its "transient failure" InvalidOperationException; the
        // classifier (used by the exception handler for the 503 "busy" answer) looks through the whole chain.
        var failure = await Assert.ThrowsAnyAsync<Exception>(() => a.CheckoutAsync(customerId, key).WaitAsync(Bound, Ct));

        var postgres = Assert.Single(InnerChain(failure).OfType<PostgresException>());
        Assert.Equal("55P03", postgres.SqlState);
        Assert.Equal(DatabaseFailureKind.TransientContention, Classify(services, failure));
        Assert.Equal([(first, StockReservation.Reserved)], a.Stock.Reservations); // the first line was reserved, the second timed out
        Assert.Equal(10, await StockOfAsync(services, first)); // and the first reservation was rolled back with the transaction
        Assert.Equal((0, 0, 2), await CountsAsync(services, customerId));

        await holding.RollbackAsync(Ct);
        await using var b = await NewBuyerAsync(services, clock);
        var retry = await b.CheckoutAsync(customerId, key).WaitAsync(Bound, Ct);
        Assert.True(retry.IsSuccess, retry.Error?.Code);
        Assert.Equal(9, await StockOfAsync(services, first));
        Assert.Equal(9, await StockOfAsync(services, last));
        Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
    }
    [Fact]
    public async Task Checkouts_with_opposite_cart_order_lock_stock_in_the_same_ascending_order_and_queue_instead_of_deadlocking()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 10, customers: 2);
        var (low, high) = (seeded.Products[0], seeded.Products[1]);
        var (customerA, customerB) = (seeded.Customers[0], seeded.Customers[1]);
        await FillCartAsync(services, clock, customerA, low, high);
        await FillCartAsync(services, clock, customerB, high, low);
        await using var a = await NewBuyerAsync(services, clock);
        await using var b = await NewBuyerAsync(services, clock);

        // The test is only meaningful if the two carts really come back in opposite order.
        Assert.Equal([low, high], (await a.Pricer.LoadLinesAsync(customerA, Ct)).Select(l => l.ProductId));
        Assert.Equal([high, low], (await b.Pricer.LoadLinesAsync(customerB, Ct)).Select(l => l.ProductId));

        var aHolds = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseA = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var aFirstDone = false;
        a.Stock.AfterReserve = async (_, _) =>
        {
            if (aFirstDone)
            {
                return;
            }

            aFirstDone = true;
            aHolds.TrySetResult(); // A holds its first stock row
            await releaseA.Task.WaitAsync(Bound, Ct);
        };
        var bFirst = new TaskCompletionSource<Guid>(TaskCreationOptions.RunContinuationsAsynchronously);
        b.Stock.BeforeReserve = productId =>
        {
            bFirst.TrySetResult(productId);
            return Task.CompletedTask;
        };

        Task<Result<CheckoutResultDto>>? aTask = null;
        Task<Result<CheckoutResultDto>>? bTask = null;
        try
        {
            aTask = a.CheckoutAsync(customerA, Guid.NewGuid().ToString());
            await aHolds.Task.WaitAsync(Bound, Ct);
            bTask = b.CheckoutAsync(customerB, Guid.NewGuid().ToString());

            // B has the opposite cart order, yet it must go for the same first row as A, and therefore wait for it.
            Assert.Equal(low, await bFirst.Task.WaitAsync(Bound, Ct));
            await database.WaitUntilBlockedAsync(b.Pid, Ct);

            releaseA.SetResult();
            var aResult = await aTask.WaitAsync(Bound, Ct);
            var bResult = await bTask.WaitAsync(Bound, Ct);

            Assert.True(aResult.IsSuccess, aResult.Error?.Code);
            Assert.True(bResult.IsSuccess, bResult.Error?.Code);
            Assert.Equal([low, high], a.Stock.Reservations.Select(r => r.ProductId));
            Assert.Equal([low, high], b.Stock.Reservations.Select(r => r.ProductId));
            Assert.Equal(8, await StockOfAsync(services, low));
            Assert.Equal(8, await StockOfAsync(services, high));
        }
        finally
        {
            releaseA.TrySetResult();
            await DrainAsync(aTask, bTask);
        }
    }

    public enum LaterLineFailure
    {
        PriceChanged,
        StockTaken,
        ProductWithdrawn,
    }

    [Theory]
    [InlineData(LaterLineFailure.PriceChanged, "checkout.price_changed", StockReservation.PriceChanged)]
    [InlineData(LaterLineFailure.StockTaken, "checkout.insufficient_stock", StockReservation.InsufficientStock)]
    [InlineData(LaterLineFailure.ProductWithdrawn, "checkout.items_unavailable", StockReservation.Unavailable)]
    public async Task A_failure_on_a_later_line_gives_back_the_stock_of_the_earlier_line_and_keeps_the_cart(
        LaterLineFailure failure, string expectedError, StockReservation expectedReservation)
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 5, customers: 1);
        var (first, last) = (seeded.Products[0], seeded.Products[1]); // the checkout reserves `first`, then `last`
        var customerId = seeded.Customers[0];
        await FillCartAsync(services, clock, customerId, first, last);
        await using var buyer = await NewBuyerAsync(services, clock);

        // Another request changes the last product in the window between pricing the cart and reserving that line.
        buyer.Stock.BeforeReserve = async productId =>
        {
            if (productId == last)
            {
                await CompeteForAsync(services, clock, last, failure);
            }
        };

        var result = await buyer.CheckoutAsync(customerId, Guid.NewGuid().ToString()).WaitAsync(Bound, Ct);

        Assert.Equal(expectedError, result.Error?.Code);
        // The first line really was reserved before the failure, so the rollback is what restores it.
        Assert.Equal([(first, StockReservation.Reserved), (last, expectedReservation)], buyer.Stock.Reservations);
        Assert.Equal(5, await StockOfAsync(services, first));
        Assert.Equal((0, 0, 2), await CountsAsync(services, customerId));
    }

    private static async Task CompeteForAsync(ServiceProvider services, TimeProvider clock, Guid productId, LaterLineFailure failure)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        if (failure == LaterLineFailure.StockTaken)
        {
            await using var tx = await db.Database.BeginTransactionAsync(Ct);
            Assert.Equal(StockReservation.Reserved,
                await scope.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(productId, 5, 100m, Ct));
            await tx.CommitAsync(Ct);
            return;
        }

        var product = await db.Products.SingleAsync(p => p.Id == productId, Ct);
        if (failure == LaterLineFailure.PriceChanged)
        {
            product.UpdateDetails(await db.Categories.SingleAsync(c => c.Id == product.CategoryId, Ct), product.Name, string.Empty, new Money(250m, Azn), clock.GetUtcNow());
        }
        else
        {
            product.Deactivate(clock.GetUtcNow());
        }

        await db.SaveChangesAsync(Ct);
    }

    [Theory]
    [InlineData(0, false, 1)] // the holder keeps the stock untouched: the first waiter takes the unit, the second must see it gone
    [InlineData(1, false, 0)] // the holder takes the last unit and commits: both waiters must re-check and refuse
    [InlineData(1, true, 1)] // the holder rolls back: exactly one waiter gets the unit
    public async Task Reservations_waiting_on_one_product_row_re_check_the_stock_after_the_lock_is_released_and_never_oversell(
        int holderTakes, bool holderRollsBack, int expectedReserved)
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 1, customers: 0);
        var productId = seeded.Products[0];
        var (holder, holding) = await database.HoldProductLockAsync(productId, holderTakes, Ct);
        await using var _ = holder;

        async Task<(AsyncServiceScope Scope, Microsoft.EntityFrameworkCore.Storage.IDbContextTransaction Tx, int Pid)> WaiterAsync()
        {
            var scope = services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var pid = await PostgresSessions.PinSessionAsync(db, Ct);
            return (scope, await db.Database.BeginTransactionAsync(Ct), pid);
        }

        var (scope1, tx1, pid1) = await WaiterAsync();
        var (scope2, tx2, pid2) = await WaiterAsync();
        await using var s1 = scope1;
        await using var s2 = scope2;
        await using var t1 = tx1;
        await using var t2 = tx2;

        async Task<StockReservation> ReserveAsync(AsyncServiceScope scope, Microsoft.EntityFrameworkCore.Storage.IDbContextTransaction tx)
        {
            var result = await scope.ServiceProvider.GetRequiredService<IProductStock>().TryReserveAsync(productId, 1, 100m, Ct);
            await tx.CommitAsync(Ct);
            return result;
        }

        var waiter1 = Task.Run(() => ReserveAsync(scope1, tx1), Ct);
        var waiter2 = Task.Run(() => ReserveAsync(scope2, tx2), Ct);
        await database.WaitUntilBlockedAsync([pid1, pid2], Ct); // both queue on the row the holder has locked

        if (holderRollsBack)
        {
            await holding.RollbackAsync(Ct);
        }
        else
        {
            await holding.CommitAsync(Ct);
        }

        var results = await Task.WhenAll(waiter1, waiter2).WaitAsync(Bound, Ct);

        // Which waiter is served first is up to the server; the invariant is how many units were handed out.
        Assert.Equal(expectedReserved, results.Count(r => r == StockReservation.Reserved));
        Assert.Equal(2 - expectedReserved, results.Count(r => r == StockReservation.InsufficientStock));
        Assert.Equal(0, await StockOfAsync(services, productId));
    }

    [Fact]
    public async Task The_database_itself_refuses_a_second_checkout_for_the_same_customer_and_key()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 3, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);
        await using var buyer = await NewBuyerAsync(services, clock);
        var key = Guid.NewGuid().ToString();
        Assert.True((await buyer.CheckoutAsync(customerId, key)).IsSuccess);

        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        db.Checkouts.Add(Checkout.Start(customerId, key, new Money(1m, Azn), clock.GetUtcNow()));
        var error = await Assert.ThrowsAnyAsync<Exception>(() => db.SaveChangesAsync(Ct));

        Assert.Equal(DatabaseFailureKind.UniqueViolation, scope.ServiceProvider.GetRequiredService<IDatabaseErrorClassifier>().Classify(error)?.Kind);
    }
}
