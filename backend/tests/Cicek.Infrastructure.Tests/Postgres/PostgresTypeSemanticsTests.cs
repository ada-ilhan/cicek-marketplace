using Cicek.Application;
using Cicek.Application.Catalog;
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
using NpgsqlTypes;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>
/// How PostgreSQL and Npgsql represent the values the application relies on (money, ids, instants, dates, text) after the
/// move from Oracle. These pin existing behaviour; none of them introduces a new rule or collation.
/// </summary>
[Collection(PostgresCollection.Name)]
public sealed class PostgresTypeSemanticsTests(PostgresTestDatabase database)
{
    private static readonly Guid RosesCategory = new("0199d6a0-0000-7000-8000-000000000011");
    private static readonly Currency Azn = Currency.FromCode("AZN");

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private async Task<NpgsqlConnection> OpenAppAsync()
    {
        var connection = new NpgsqlConnection(database.RequiredSettings.AppConnectionString());
        await connection.OpenAsync(Ct);
        return connection;
    }

    private static async Task<T> ScalarAsync<T>(NpgsqlConnection connection, string sql, params NpgsqlParameter[] parameters)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        command.Parameters.AddRange(parameters);
        await using var reader = await command.ExecuteReaderAsync(Ct);
        Assert.True(await reader.ReadAsync(Ct));
        return reader.GetFieldValue<T>(0); // the typed read, not the provider's default CLR type (a DateTime for timestamptz and date)
    }

    private ServiceProvider AppServices() =>
        PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration(), services =>
        {
            services.AddApplication();
            services.AddOptions<MarketplaceOptions>();
        });

    private static async Task<(Guid ShopId, Guid[] ProductIds)> SeedShopAsync(ServiceProvider services, params string[] productNames)
    {
        var now = DateTimeOffset.UtcNow;
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var owner = new AppUser { UserName = $"owner.{Guid.NewGuid():N}", Email = "o@example.com", CreatedAt = now };
        db.Users.Add(owner);
        var shop = Shop.Apply(owner.Id, $"semantics-{Guid.NewGuid():N}"[..30], new ShopProfile("Semantics Shop", "", "s@example.com", "+905551112233", "Cad. 1", "Kadıköy", "İstanbul", ""), now);
        shop.Approve(now);
        db.Shops.Add(shop);
        var category = await db.Categories.SingleAsync(c => c.Id == RosesCategory, Ct);
        var products = productNames.Select(name => Product.Create(shop.Id, category, name, "", new Money(10m, Azn), 1, now)).ToArray();
        db.Products.AddRange(products);
        await db.SaveChangesAsync(Ct);
        return (shop.Id, [.. products.Select(p => p.Id)]);
    }

    // ---- money: numeric(19,4) ----

    [Theory]
    [InlineData("0.0001")]
    [InlineData("999999999999999.9999")]
    [InlineData("1.5")]
    public async Task Money_amounts_at_the_edges_of_numeric_19_4_round_trip_exactly(string amount)
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var (_, products) = await SeedShopAsync(services, "Edge");
        var value = decimal.Parse(amount, System.Globalization.CultureInfo.InvariantCulture);
        await using var connection = await OpenAppAsync();

        var stored = await ScalarAsync<decimal>(connection, "UPDATE cicek.cat_products SET price_amount = @p WHERE id = @id RETURNING price_amount",
            new NpgsqlParameter("p", value), new NpgsqlParameter("id", products[0]));

        Assert.Equal(value, stored);
    }

    [Fact]
    public async Task An_amount_beyond_15_integer_digits_is_refused_by_the_database()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var (_, products) = await SeedShopAsync(services, "Overflow");
        await using var connection = await OpenAppAsync();
        await using var command = new NpgsqlCommand("UPDATE cicek.cat_products SET price_amount = @p WHERE id = @id", connection);
        command.Parameters.AddWithValue("p", 1_000_000_000_000_000.0000m);
        command.Parameters.AddWithValue("id", products[0]);

        var error = await Assert.ThrowsAsync<PostgresException>(() => command.ExecuteNonQueryAsync(Ct));

        Assert.Equal(PostgresErrorCodes.NumericValueOutOfRange, error.SqlState);
    }

    [Fact]
    public async Task The_database_rounds_a_fifth_decimal_half_away_from_zero_so_only_the_Money_type_guards_the_scale()
    {
        database.SkipIfUnavailable();
        await using var connection = await OpenAppAsync();

        // Characterisation of the engine, not a business rule: the domain refuses such amounts before they get here.
        Assert.Equal(0.0001m, await ScalarAsync<decimal>(connection, "SELECT @v::numeric(19,4)", new NpgsqlParameter("v", 0.00005m)));
        Assert.Equal(0m, await ScalarAsync<decimal>(connection, "SELECT @v::numeric(19,4)", new NpgsqlParameter("v", 0.00004m)));
        Assert.Equal(-0.0001m, await ScalarAsync<decimal>(connection, "SELECT @v::numeric(19,4)", new NpgsqlParameter("v", -0.00005m)));
        Assert.Throws<ArgumentException>(() => new Money(0.00005m, Azn));
    }

    // ---- uuid ----

    [Fact]
    public async Task A_guid_is_stored_as_a_native_uuid_with_the_same_text_form()
    {
        database.SkipIfUnavailable();
        await using var connection = await OpenAppAsync();
        var guid = new Guid("00112233-4455-6677-8899-aabbccddeeff"); // bytes that differ between .NET's layout and the RFC 4122 layout

        var text = await ScalarAsync<string>(connection, "SELECT @g::text", new NpgsqlParameter("g", guid));
        var back = await ScalarAsync<Guid>(connection, "SELECT @g", new NpgsqlParameter("g", guid));

        Assert.Equal("00112233-4455-6677-8899-aabbccddeeff", text);
        Assert.Equal(guid, back);
    }

    [Fact]
    public async Task Version_7_ids_sort_in_creation_order_by_uuid_and_by_text_alike()
    {
        database.SkipIfUnavailable();
        await using var connection = await OpenAppAsync();
        var start = new DateTimeOffset(2026, 10, 13, 9, 0, 0, TimeSpan.Zero);
        var created = Enumerable.Range(0, 6).Select(i => Guid.CreateVersion7(start.AddMilliseconds(i * 5))).ToArray();
        var shuffled = new[] { created[3], created[0], created[5], created[1], created[4], created[2] };

        async Task<Guid[]> OrderedAsync(string orderBy)
        {
            await using var command = new NpgsqlCommand($"SELECT x FROM unnest(@ids) AS x ORDER BY {orderBy}", connection);
            command.Parameters.AddWithValue("ids", shuffled);
            var result = new List<Guid>();
            await using var reader = await command.ExecuteReaderAsync(Ct);
            while (await reader.ReadAsync(Ct))
            {
                result.Add(reader.GetGuid(0));
            }

            return [.. result];
        }

        Assert.Equal(created, await OrderedAsync("x"));
        Assert.Equal(created, await OrderedAsync("x::text COLLATE \"C\""));
    }

    // ---- instants and dates ----

    [Theory]
    [InlineData("Asia/Baku")]
    [InlineData("America/New_York")]
    public async Task An_instant_is_the_same_whatever_time_zone_the_session_uses(string sessionZone)
    {
        database.SkipIfUnavailable();
        await using var connection = await OpenAppAsync();
        await using (var set = new NpgsqlCommand($"SET TIME ZONE '{sessionZone}'", connection))
        {
            await set.ExecuteNonQueryAsync(Ct);
        }

        Assert.Equal(sessionZone, await ScalarAsync<string>(connection, "SELECT current_setting('TimeZone')")); // the zone really changed
        var instant = new DateTimeOffset(2026, 12, 31, 23, 30, 15, 123, TimeSpan.Zero).AddTicks(4560);

        var back = await ScalarAsync<DateTimeOffset>(connection, "SELECT @t",
            new NpgsqlParameter("t", NpgsqlDbType.TimestampTz) { Value = instant });

        Assert.Equal(instant, back);
        Assert.Equal(TimeSpan.Zero, back.Offset);
    }

    [Theory]
    [InlineData("Pacific/Kiritimati")] // UTC+14
    [InlineData("Pacific/Pago_Pago")] // UTC-11
    public async Task A_date_never_shifts_a_day_whatever_time_zone_the_session_uses(string sessionZone)
    {
        database.SkipIfUnavailable();
        await using var connection = await OpenAppAsync();
        await using (var set = new NpgsqlCommand($"SET TIME ZONE '{sessionZone}'", connection))
        {
            await set.ExecuteNonQueryAsync(Ct);
        }

        Assert.Equal(sessionZone, await ScalarAsync<string>(connection, "SELECT current_setting('TimeZone')"));
        foreach (var day in new[] { new DateOnly(2026, 10, 14), new DateOnly(2026, 12, 31), new DateOnly(2027, 1, 1) })
        {
            Assert.Equal(day, await ScalarAsync<DateOnly>(connection, "SELECT @d", new NpgsqlParameter("d", NpgsqlDbType.Date) { Value = day }));
            Assert.Equal(day.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture), await ScalarAsync<string>(connection, "SELECT @d::text", new NpgsqlParameter("d", NpgsqlDbType.Date) { Value = day }));
        }
    }

    // ---- NULL and empty text ----

    [Fact]
    public async Task Empty_text_is_a_value_of_its_own_and_not_null()
    {
        database.SkipIfUnavailable();
        await using var connection = await OpenAppAsync();
        Assert.False(await ScalarAsync<bool>(connection, "SELECT '' IS NULL"));
        Assert.Equal(0, await ScalarAsync<int>(connection, "SELECT length('')"));
        Assert.True(await ScalarAsync<bool>(connection, "SELECT NULL::text IS NULL"));

        // Oracle treated '' as NULL; PostgreSQL stores the empty string as a value of its own.
        await using var services = AppServices();
        var (_, products) = await SeedShopAsync(services, "No description");
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        // The domain turns a blank description into NULL (existing rule), so the empty string has to be written directly.
        Assert.Null(await db.Products.AsNoTracking().Where(p => p.Id == products[0]).Select(p => p.Description).SingleAsync(Ct));
        Assert.False(await ScalarAsync<bool>(connection,
            "UPDATE cicek.cat_products SET description = '' WHERE id = @id RETURNING description IS NULL", new NpgsqlParameter("id", products[0])));
        Assert.Equal(string.Empty, await db.Products.AsNoTracking().Where(p => p.Id == products[0]).Select(p => p.Description).SingleAsync(Ct));
    }

    // ---- text ordering and search ----

    [Fact]
    public async Task Binary_ordering_puts_Azerbaijani_and_Turkish_letters_by_code_point_after_ASCII()
    {
        database.SkipIfUnavailable();
        await using var connection = await OpenAppAsync();
        string[] expected = ["c", "d", "z", "ç", "ö", "ü", "ğ", "İ", "ı", "ş", "ə"]; // U+0063 .. U+007A, U+00E7, U+00F6, U+00FC, U+011F, U+0130, U+0131, U+015F, U+0259
        var shuffled = new[] { "ə", "z", "ş", "c", "ı", "ü", "d", "İ", "ç", "ğ", "ö" };
        await using var command = new NpgsqlCommand("SELECT v FROM unnest(@v) AS v ORDER BY v COLLATE \"C\"", connection);
        command.Parameters.AddWithValue("v", shuffled);
        var ordered = new List<string>();
        await using (var reader = await command.ExecuteReaderAsync(Ct))
        {
            while (await reader.ReadAsync(Ct))
            {
                ordered.Add(reader.GetString(0));
            }
        }

        Assert.Equal(expected, ordered);
        Assert.Equal(expected.OrderBy(s => s, StringComparer.Ordinal), ordered); // identical to the ordinal order the application uses
        Assert.False(await ScalarAsync<bool>(connection, "SELECT 'a' = 'A'"));
        Assert.False(await ScalarAsync<bool>(connection, "SELECT 'İ' = 'i'"));
    }

    [Fact]
    public async Task Every_character_column_of_the_deployed_schema_uses_the_binary_collation()
    {
        database.SkipIfUnavailable();
        await using var connection = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await connection.OpenAsync(Ct);
        await using var command = new NpgsqlCommand(
            "SELECT table_name || '.' || column_name FROM information_schema.columns " +
            "WHERE table_schema = 'cicek' AND table_name NOT LIKE '\\_\\_ef%' AND data_type IN ('text', 'character varying', 'character') " +
            "AND collation_name IS DISTINCT FROM 'C' ORDER BY 1", connection);
        var others = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(Ct);
        while (await reader.ReadAsync(Ct))
        {
            others.Add(reader.GetString(0));
        }

        Assert.Empty(others);
    }

    [Fact]
    public async Task Catalogue_search_folds_Turkish_letters_treats_wildcards_literally_and_does_not_fold_the_schwa()
    {
        database.SkipIfUnavailable();
        await using var services = AppServices();
        var (shopId, _) = await SeedShopAsync(services, "100% Gül", "A_B", "Back\\slash", "İSTANBUL ÇİÇEĞİ", "Şəkər");
        await using var scope = services.CreateAsyncScope();
        var search = scope.ServiceProvider.GetRequiredService<SearchProductsHandler>();

        async Task<string[]> FindAsync(string? term) =>
            [.. (await search.HandleAsync(new ProductSearchQuery(term, null, shopId, null, null, false, default), new PageRequest(1, 50), Ct))
                .Items.Select(p => p.Name).Order(StringComparer.Ordinal)];

        Assert.Equal(["100% Gül"], await FindAsync("%")); // '%' and '_' are literal characters, not wildcards
        Assert.Equal(["A_B"], await FindAsync("_"));
        Assert.Equal(["Back\\slash"], await FindAsync("\\"));
        foreach (var term in new[] { "istanbul cicegi", "ISTANBUL", "ıstanbul", "ÇİÇEĞİ" })
        {
            Assert.Equal(["İSTANBUL ÇİÇEĞİ"], await FindAsync(term));
        }

        Assert.Equal(["Şəkər"], await FindAsync("şəkər"));
        Assert.Empty(await FindAsync("seker")); // current behaviour: the schwa is not folded to 'e'
        Assert.Equal(5, (await FindAsync(null)).Length); // no search term: everything of the shop
    }
}
