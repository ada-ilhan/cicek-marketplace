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
    private sealed class Buyer(AsyncServiceScope scope, GatingStock stock, PlaceCheckoutHandler handler, CartPricer pricer, CheckoutRequest request, int pid)
        : IAsyncDisposable
    {
        public GatingStock Stock { get; } = stock;

        public CartPricer Pricer { get; } = pricer;

        public int Pid { get; } = pid;

        public Task<Result<CheckoutResultDto>> CheckoutAsync(Guid customerId, string key) =>
            Task.Run(() => handler.HandleAsync(customerId, key, request, Ct), Ct);

        public ValueTask DisposeAsync() => scope.DisposeAsync();
    }

    private static async Task<Buyer> NewBuyerAsync(ServiceProvider services, TimeProvider clock)
    {
        var scope = services.CreateAsyncScope();
        var provider = scope.ServiceProvider;
        var pid = await PostgresSessions.PinSessionAsync(provider.GetRequiredService<AppDbContext>(), Ct);
        var stock = new GatingStock(provider.GetRequiredService<IProductStock>());
        var pricer = provider.GetRequiredService<CartPricer>();
        var calendar = provider.GetRequiredService<MarketCalendar>();
        var handler = new PlaceCheckoutHandler(
            provider.GetRequiredService<IAppDbContext>(), stock, pricer, calendar,
            provider.GetRequiredService<IDatabaseErrorClassifier>(), clock, NullLogger<PlaceCheckoutHandler>.Instance);
        var request = new CheckoutRequest("Ayşe", "+905550000000", "Moda Cad. 5", "Kadıköy", "İstanbul", "34710", calendar.Today.AddDays(1), null);
        return new Buyer(scope, stock, handler, pricer, request, pid);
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

    [Theory]
    [InlineData(10, StockReservation.Reserved, 9)]
    [InlineData(1, StockReservation.InsufficientStock, 0)]
    public async Task Same_key_checkouts_that_both_passed_the_idempotency_check_create_one_order_and_the_loser_replays(
        int stock, StockReservation loserReservation, int finalStock)
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);
        await using var a = await NewBuyerAsync(services, clock);
        await using var b = await NewBuyerAsync(services, clock);
        var key = Guid.NewGuid().ToString();

        // Both stop right before their first reservation: each has already found no checkout for the key and priced the cart.
        var (aAtGate, releaseA) = PauseBeforeReserve(a.Stock);
        var (bAtGate, releaseB) = PauseBeforeReserve(b.Stock);
        var aTask = a.CheckoutAsync(customerId, key);
        var bTask = b.CheckoutAsync(customerId, key);
        try
        {
            await Task.WhenAll(aAtGate, bAtGate).WaitAsync(Bound, Ct);

            releaseA.SetResult();
            var aResult = await aTask.WaitAsync(Bound, Ct); // A places the order and commits
            releaseB.SetResult();
            var bResult = await bTask.WaitAsync(Bound, Ct); // B loses at the unique index (stock left) or at the reservation (no stock left)

            Assert.True(aResult.IsSuccess, aResult.Error?.Code);
            Assert.True(bResult.IsSuccess, bResult.Error?.Code);
            Assert.False(aResult.Value.Replayed);
            Assert.True(bResult.Value.Replayed);
            Assert.Equal(aResult.Value.CheckoutId, bResult.Value.CheckoutId);
            Assert.Equal(aResult.Value.Orders.Select(o => o.OrderNumber), bResult.Value.Orders.Select(o => o.OrderNumber));
            Assert.Equal(loserReservation, Assert.Single(b.Stock.Reservations).Result); // proves which path the loser took
            Assert.Equal(finalStock, await StockOfAsync(services, productId)); // the loser's reservation was rolled back
            Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
        }
        finally
        {
            releaseA.TrySetResult();
            releaseB.TrySetResult();
            await DrainAsync(aTask, bTask);
        }
    }

    [Fact]
    public async Task Two_checkouts_of_one_cart_under_different_keys_create_one_order_and_the_second_is_told_the_cart_changed()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);
        await using var a = await NewBuyerAsync(services, clock);
        await using var b = await NewBuyerAsync(services, clock);

        // Two tabs, two keys, one cart: both stop right before their first reservation, each having priced the same cart.
        var (aAtGate, releaseA) = PauseBeforeReserve(a.Stock);
        var (bAtGate, releaseB) = PauseBeforeReserve(b.Stock);
        var aTask = a.CheckoutAsync(customerId, Guid.NewGuid().ToString());
        var bTask = b.CheckoutAsync(customerId, Guid.NewGuid().ToString());
        try
        {
            await Task.WhenAll(aAtGate, bAtGate).WaitAsync(Bound, Ct);

            releaseA.SetResult();
            var aResult = await aTask.WaitAsync(Bound, Ct); // A places the order, deletes the cart rows and commits
            releaseB.SetResult();
            var bResult = await bTask.WaitAsync(Bound, Ct); // B reserves, then finds the rows it priced already consumed

            Assert.True(aResult.IsSuccess, aResult.Error?.Code);
            Assert.Equal("checkout.cart_changed", bResult.Error?.Code);
            Assert.Equal(StockReservation.Reserved, Assert.Single(b.Stock.Reservations).Result); // B really got as far as reserving
            Assert.Equal(9, await StockOfAsync(services, productId)); // and its reservation was rolled back
            Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
        }
        finally
        {
            releaseA.TrySetResult();
            releaseB.TrySetResult();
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

    /// <summary>
    /// The customer edits the cart (another tab, another device) after the checkout has re-read it inside its transaction and
    /// before it consumed it. The edit is committed first; the checkout must then be refused as a whole (stock given back, no
    /// order) and the edit must survive, instead of being swallowed by an order built from the old cart. The clock is NOT advanced
    /// for the edit, so the protection cannot depend on the cart's timestamp happening to change.
    /// </summary>
    [Theory]
    [InlineData(CartEdit.QuantityChanged)]
    [InlineData(CartEdit.ProductAdded)]
    [InlineData(CartEdit.ProductRemoved)]
    [InlineData(CartEdit.CartCleared)]
    public async Task A_cart_edit_committed_while_the_checkout_is_in_flight_refuses_the_checkout_and_is_kept(CartEdit edit)
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(MicrosecondAlignedNow());
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 2, stock: 10, customers: 1);
        var (first, second, customerId) = (seeded.Products[0], seeded.Products[1], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, first);
        await using var a = await NewBuyerAsync(services, clock);
        var (aAtGate, releaseA) = PauseBeforeReserve(a.Stock);
        var aTask = a.CheckoutAsync(customerId, Guid.NewGuid().ToString());
        try
        {
            await aAtGate.WaitAsync(Bound, Ct); // A has priced and re-read the cart, and reserves nothing yet

            await using (var scope = services.CreateAsyncScope())
            {
                var provider = scope.ServiceProvider;
                switch (edit)
                {
                    case CartEdit.QuantityChanged:
                        Assert.True((await provider.GetRequiredService<SetCartItemHandler>().HandleAsync(customerId, first, 3, Ct)).IsSuccess);
                        break;
                    case CartEdit.ProductAdded:
                        Assert.True((await provider.GetRequiredService<SetCartItemHandler>().HandleAsync(customerId, second, 1, Ct)).IsSuccess);
                        break;
                    case CartEdit.ProductRemoved:
                        Assert.True((await provider.GetRequiredService<RemoveCartItemHandler>().HandleAsync(customerId, first, Ct)).IsSuccess);
                        break;
                    default:
                        await provider.GetRequiredService<ClearCartHandler>().HandleAsync(customerId, Ct);
                        break;
                }
            }

            releaseA.SetResult();
            var result = await aTask.WaitAsync(Bound, Ct);

            Assert.Equal("checkout.cart_changed", result.Error?.Code);
            Assert.Equal(StockReservation.Reserved, Assert.Single(a.Stock.Reservations).Result); // A really got as far as reserving
            Assert.Equal(10, await StockOfAsync(services, first)); // and its reservation was rolled back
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
            releaseA.TrySetResult();
            await DrainAsync(aTask);
        }
    }

    [Fact]
    public async Task A_cart_edit_prepared_before_a_checkout_committed_is_refused_instead_of_resurrecting_the_consumed_cart()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 1);
        var (productId, customerId) = (seeded.Products[0], seeded.Customers[0]);
        await FillCartAsync(services, clock, customerId, productId);

        // The edit is loaded (another tab holds the cart as it was), then the checkout places the order, then the edit is saved.
        await using var editScope = services.CreateAsyncScope();
        var editDb = editScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var cart = await editDb.Carts.Include(c => c.Items).SingleAsync(c => c.CustomerId == customerId, Ct);

        await using (var buyer = await NewBuyerAsync(services, clock))
        {
            Assert.True((await buyer.CheckoutAsync(customerId, Guid.NewGuid().ToString())).IsSuccess);
        }

        cart.SetQuantity(productId, 4, clock.GetUtcNow()); // same clock reading as the last cart write
        await Assert.ThrowsAsync<ConcurrencyConflictException>(() => ((IAppDbContext)editDb).SaveChangesAsync(Ct));
        Assert.Equal((1, 1, 0), await CountsAsync(services, customerId));
        Assert.Empty(await CartContentAsync(services, customerId));
    }

    [Fact]
    public async Task A_cart_edit_by_an_unrelated_customer_does_not_disturb_a_checkout()
    {
        database.SkipIfUnavailable();
        var clock = new FakeTimeProvider(DateTimeOffset.UtcNow);
        await using var services = AppServices(clock);
        var seeded = await SeedAsync(services, clock, products: 1, stock: 10, customers: 2);
        var (productId, buyerId, otherId) = (seeded.Products[0], seeded.Customers[0], seeded.Customers[1]);
        await FillCartAsync(services, clock, buyerId, productId);
        await FillCartAsync(services, clock, otherId, productId);
        await using var a = await NewBuyerAsync(services, clock);
        var (aAtGate, releaseA) = PauseBeforeReserve(a.Stock);
        var aTask = a.CheckoutAsync(buyerId, Guid.NewGuid().ToString());
        try
        {
            await aAtGate.WaitAsync(Bound, Ct);
            await using (var scope = services.CreateAsyncScope())
            {
                Assert.True((await scope.ServiceProvider.GetRequiredService<SetCartItemHandler>().HandleAsync(otherId, productId, 5, Ct)).IsSuccess);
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
    public async Task A_same_key_checkout_waits_for_the_product_lock_of_the_first_and_replays_it_after_it_commits()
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
            aHolds.TrySetResult(); // the stock row is now locked by A's open transaction
            await releaseA.Task.WaitAsync(Bound, Ct);
        };
        Task<Result<CheckoutResultDto>>? aTask = null;
        Task<Result<CheckoutResultDto>>? bTask = null;
        try
        {
            aTask = a.CheckoutAsync(customerId, key);
            await aHolds.Task.WaitAsync(Bound, Ct);

            bTask = b.CheckoutAsync(customerId, key); // finds no checkout yet (A has not committed) and queues on the row
            await database.WaitUntilBlockedAsync(b.Pid, Ct);
            Assert.False(bTask.IsCompleted);

            releaseA.SetResult();
            var aResult = await aTask.WaitAsync(Bound, Ct);
            var bResult = await bTask.WaitAsync(Bound, Ct);

            Assert.False(aResult.Value.Replayed);
            Assert.True(bResult.Value.Replayed);
            Assert.Equal(aResult.Value.CheckoutId, bResult.Value.CheckoutId);
            Assert.Equal(StockReservation.Reserved, Assert.Single(b.Stock.Reservations).Result); // B did reserve, then lost at the unique index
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
