using Cicek.Application.Abstractions.Persistence;
using Cicek.Infrastructure.Persistence;
using Cicek.Tests.Shared;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;

namespace Cicek.Infrastructure.Tests.Postgres;

/// <summary>Migrations, role provisioning, privilege synchronization and least-privilege access against a real PostgreSQL database.</summary>
[Collection(PostgresCollection.Name)]
public sealed class PostgresDeploymentTests(PostgresTestDatabase database)
{
    private const string SchemaTablesQuery = "SELECT relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'cicek' AND c.relkind IN ('r', 'p') ORDER BY relname";

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task Migrations_apply_to_a_clean_database_and_every_object_is_owned_by_the_owner_role()
    {
        database.SkipIfUnavailable();
        Assert.NotEmpty(database.Deployment!.AppliedMigrations);

        var owners = await QueryOwnerAsync("SELECT DISTINCT tableowner FROM pg_catalog.pg_tables WHERE schemaname = 'cicek' ORDER BY 1");
        var schemaOwner = await QueryOwnerAsync("SELECT nspowner::regrole::text FROM pg_catalog.pg_namespace WHERE nspname = 'cicek'");
        var history = await QueryOwnerAsync("SELECT count(*)::text FROM cicek.__ef_migrations_history");

        Assert.Equal([DatabaseDeployment.OwnerRole], owners);
        Assert.Equal([DatabaseDeployment.OwnerRole], schemaOwner);
        Assert.Equal([database.Deployment.AppliedMigrations.Count.ToString(System.Globalization.CultureInfo.InvariantCulture)], history);
    }

    [Fact]
    public async Task Nothing_is_created_outside_the_application_schema()
    {
        database.SkipIfUnavailable();

        var publicObjects = await QueryOwnerAsync("SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'S')");

        Assert.Empty(publicObjects);
    }

    [Fact]
    public async Task The_baseline_seeds_the_reference_categories_and_the_deployment_seeds_the_roles()
    {
        database.SkipIfUnavailable();

        var categories = await QueryOwnerAsync("SELECT name FROM cicek.cat_categories WHERE id IN ('0199d6a0-0000-7000-8000-000000000001', '0199d6a0-0000-7000-8000-000000000011') ORDER BY id");
        var roles = await QueryOwnerAsync("SELECT name FROM cicek.idn_roles ORDER BY name");

        Assert.Equal(["Çiçəklər", "Qızılgüllər"], categories);
        Assert.Contains("Administrator", roles);
        Assert.Contains("Customer", roles);
    }

    [Fact]
    public async Task Deployment_is_idempotent()
    {
        database.SkipIfUnavailable();
        await using var services = PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration());
        await using var scope = services.CreateAsyncScope();

        var second = await scope.ServiceProvider.GetRequiredService<DatabaseDeployment>()
            .DeployAsync(database.RequiredSettings.RuntimeRole, Ct);

        Assert.Empty(second.AppliedMigrations);
        Assert.Equal(0, second.GrantChanges);
        Assert.Empty(second.SeededRoles);
    }

    [Fact]
    public async Task The_baseline_seeds_every_reference_category_with_its_name_and_hierarchy()
    {
        database.SkipIfUnavailable();

        var categories = await QueryOwnerAsync("SELECT name || '|' || slug || '|' || COALESCE(parent_id::text, '') FROM cicek.cat_categories ORDER BY id");

        Assert.Equal(
            [
                "Çiçəklər|cicekler|",
                "Hədiyyələr|hediyeler|",
                "Qızılgüllər|guller|0199d6a0-0000-7000-8000-000000000001",
                "Orxideyalar|orkideler|0199d6a0-0000-7000-8000-000000000001",
                "Buketlər|buketler|0199d6a0-0000-7000-8000-000000000001",
                "Qabda çiçəklər|saksi-cicekleri|0199d6a0-0000-7000-8000-000000000001",
                "Şokoladlar|cikolatalar|0199d6a0-0000-7000-8000-000000000002",
                "Hədiyyə səbətləri|hediye-sepetleri|0199d6a0-0000-7000-8000-000000000002",
                "Yumşaq oyuncaqlar|pelus-oyuncaklar|0199d6a0-0000-7000-8000-000000000002",
            ],
            categories);
    }

    [Fact]
    public async Task Running_the_deployment_again_never_overwrites_a_category_name_an_administrator_changed()
    {
        // The invariant the removed Oracle data-migration test protected: seed data is inserted once and never reset.
        database.SkipIfUnavailable();
        const string seeded = "Yumşaq oyuncaqlar";
        const string edited = "Administrator edited name";
        const string id = "0199d6a0-0000-7000-8000-000000000023";
        await ExecuteOwnerAsync($"UPDATE cicek.cat_categories SET name = '{edited}' WHERE id = '{id}'");
        try
        {
            await using var services = PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration());
            await using var scope = services.CreateAsyncScope();
            await scope.ServiceProvider.GetRequiredService<DatabaseDeployment>().DeployAsync(database.RequiredSettings.RuntimeRole, Ct);

            Assert.Equal([edited], await QueryOwnerAsync($"SELECT name FROM cicek.cat_categories WHERE id = '{id}'"));
            Assert.Equal(["9"], await QueryOwnerAsync("SELECT count(*)::text FROM cicek.cat_categories"));
        }
        finally
        {
            await ExecuteOwnerAsync($"UPDATE cicek.cat_categories SET name = '{seeded}' WHERE id = '{id}'");
        }
    }

    [Fact]
    public async Task Deployment_refuses_to_run_without_the_owner_role()
    {
        database.SkipIfUnavailable();
        var configuration = database.RequiredSettings.OwnerConfiguration();
        configuration["Database:Role"] = null;
        await using var services = PostgresTestDatabase.CreateServices(configuration);
        await using var scope = services.CreateAsyncScope();

        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            scope.ServiceProvider.GetRequiredService<DatabaseDeployment>().DeployAsync(database.RequiredSettings.RuntimeRole, Ct));

        Assert.Contains(DatabaseDeployment.OwnerRole, error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Runtime_role_receives_exactly_the_policy_privileges_and_PUBLIC_receives_none()
    {
        database.SkipIfUnavailable();
        var tables = await QueryOwnerAsync(SchemaTablesQuery);
        var expected = tables.SelectMany(t => SchemaPrivilegeSynchronizer.DesiredPrivileges(t).Select(p => $"{t}:{p}")).Order(StringComparer.Ordinal).ToList();

        var granted = await TablePrivilegesAsync(database.RequiredSettings.RuntimeRole);
        var publicGrants = await QueryOwnerAsync(
            "SELECT c.relname || ':' || a.privilege_type FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
            "CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) a " +
            "WHERE n.nspname = 'cicek' AND c.relkind IN ('r', 'p') AND a.grantee = 0");

        Assert.Equal(expected, granted);
        Assert.Contains("__ef_migrations_history:SELECT", granted);
        Assert.Equal(4, granted.Count(p => p.StartsWith("idn_users:", StringComparison.Ordinal)));
        Assert.Equal(["aud_audit_entries:INSERT", "aud_audit_entries:SELECT"], granted.Where(p => p.StartsWith("aud_audit_entries:", StringComparison.Ordinal)));
        Assert.Equal(["shp_shop_submissions:INSERT", "shp_shop_submissions:SELECT"], granted.Where(p => p.StartsWith("shp_shop_submissions:", StringComparison.Ordinal)));
        Assert.Empty(publicGrants);
    }

    [Fact]
    public async Task The_login_roles_hold_no_privileges_of_their_own_only_through_the_runtime_role()
    {
        database.SkipIfUnavailable();

        var direct = await TablePrivilegesAsync(database.RequiredSettings.AppUser);
        var canSelect = await QueryOwnerAsync("SELECT pg_catalog.has_table_privilege('" + database.RequiredSettings.AppUser + "', 'cicek.cat_products', 'SELECT')::text");

        Assert.Empty(direct);
        Assert.Equal(["true"], canSelect);
    }

    [Fact]
    public async Task Role_attributes_follow_least_privilege()
    {
        database.SkipIfUnavailable();

        var attributes = await QueryOwnerAsync(
            "SELECT rolname || ':' || rolsuper::text || ':' || rolcreatedb::text || ':' || rolcreaterole::text || ':' || rolreplication::text || ':' || rolbypassrls::text || ':' || rolcanlogin::text || ':' || rolinherit::text " +
            "FROM pg_catalog.pg_roles WHERE rolname IN ('cicek_owner', 'cicek_migrator', 'cicek_app_role', 'cicek_app') ORDER BY rolname");

        Assert.Equal(
            [
                "cicek_app:false:false:false:false:false:true:true",
                "cicek_app_role:false:false:false:false:false:false:true",
                "cicek_migrator:false:false:false:false:false:true:false",
                "cicek_owner:false:false:false:false:false:false:true",
            ],
            attributes);
    }

    [Fact]
    public async Task Runtime_user_cannot_run_DDL_or_take_over_a_role()
    {
        database.SkipIfUnavailable();
        await using var app = new NpgsqlConnection(database.RequiredSettings.AppConnectionString());
        await app.OpenAsync(Ct);

        foreach (var sql in new[]
                 {
                     "CREATE TABLE cicek.should_not_exist (id integer)",
                     "CREATE TABLE public.should_not_exist (id integer)",
                     "CREATE SCHEMA should_not_exist",
                     "ALTER TABLE cicek.cat_products ADD COLUMN should_not_exist integer",
                     "DROP TABLE cicek.cat_products",
                     "TRUNCATE cicek.cat_products",
                     "ALTER TABLE cicek.shp_shop_submissions ADD COLUMN should_not_exist integer",
                     "DROP TABLE cicek.shp_shop_submissions",
                     "SET ROLE cicek_owner",
                     "CREATE ROLE should_not_exist",
                 })
        {
            await using var command = app.CreateCommand();
            command.CommandText = sql;
            var error = await Assert.ThrowsAsync<PostgresException>(() => command.ExecuteNonQueryAsync(Ct));
            Assert.True(error.SqlState == PostgresErrorCodes.InsufficientPrivilege, $"'{sql}' failed with SQLSTATE {error.SqlState} instead of 42501");
        }
    }

    [Fact]
    public async Task The_runtime_connection_resolves_names_in_the_application_schema_only()
    {
        database.SkipIfUnavailable();
        await using var app = new NpgsqlConnection(database.RequiredSettings.AppConnectionString());
        await app.OpenAsync(Ct);
        await using var command = app.CreateCommand();
        command.CommandText = "SHOW search_path";

        Assert.Equal("cicek", (string?)await command.ExecuteScalarAsync(Ct));
    }

    [Fact]
    public async Task Privilege_synchronization_repairs_drift_to_exactly_the_policy_and_then_changes_nothing()
    {
        database.SkipIfUnavailable();
        var role = database.RequiredSettings.RuntimeRole;

        // Drift introduced by hand: a rewrite right on an append-only table, TRUNCATE on a business table, a missing SELECT.
        await ExecuteOwnerAsync(
            $"GRANT UPDATE ON cicek.aud_audit_entries TO {role}; " +
            $"GRANT TRUNCATE ON cicek.cat_products TO {role}; " +
            $"REVOKE SELECT ON cicek.shp_shops FROM {role}");

        await using var services = PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration());
        await using var scope = services.CreateAsyncScope();
        var synchronizer = scope.ServiceProvider.GetRequiredService<SchemaPrivilegeSynchronizer>();

        var repaired = await synchronizer.SyncAsync(role, Ct);
        var again = await synchronizer.SyncAsync(role, Ct);

        Assert.Equal(3, repaired);
        Assert.Equal(0, again);
        var tables = await QueryOwnerAsync(SchemaTablesQuery);
        Assert.Equal(
            tables.SelectMany(t => SchemaPrivilegeSynchronizer.DesiredPrivileges(t).Select(p => $"{t}:{p}")).Order(StringComparer.Ordinal),
            await TablePrivilegesAsync(role));
    }

    [Fact]
    public async Task Privilege_synchronization_removes_rewrite_rights_from_the_shop_submission_history()
    {
        database.SkipIfUnavailable();
        var role = database.RequiredSettings.RuntimeRole;
        await ExecuteOwnerAsync($"GRANT UPDATE, DELETE, TRUNCATE ON cicek.shp_shop_submissions TO {role}");
        await using var services = PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration());
        await using var scope = services.CreateAsyncScope();
        var synchronizer = scope.ServiceProvider.GetRequiredService<SchemaPrivilegeSynchronizer>();

        var repaired = await synchronizer.SyncAsync(role, Ct);
        var again = await synchronizer.SyncAsync(role, Ct);

        Assert.Equal(3, repaired);
        Assert.Equal(0, again);
        Assert.Equal(
            ["shp_shop_submissions:INSERT", "shp_shop_submissions:SELECT"],
            (await TablePrivilegesAsync(role)).Where(p => p.StartsWith("shp_shop_submissions:", StringComparison.Ordinal)));
    }

    [Theory]
    [InlineData("bad name; DROP TABLE x", "schema_access.invalid_grantee")]
    [InlineData("Upper_Case", "schema_access.invalid_grantee")]
    [InlineData("cicek_no_such_role_test", "schema_access.grantee_not_found")]
    public async Task Privilege_synchronization_rejects_unsafe_or_unknown_grantees_with_a_stable_code(string grantee, string expectedCode)
    {
        database.SkipIfUnavailable();
        await using var services = PostgresTestDatabase.CreateServices(database.RequiredSettings.OwnerConfiguration());
        await using var scope = services.CreateAsyncScope();
        var synchronizer = scope.ServiceProvider.GetRequiredService<SchemaPrivilegeSynchronizer>();

        var exception = await Assert.ThrowsAsync<SchemaAccessException>(() => synchronizer.SyncAsync(grantee, Ct));

        Assert.Equal(expectedCode, exception.Code);
    }

    [Fact]
    public async Task Runtime_status_probe_reads_the_migration_history_in_the_application_schema()
    {
        database.SkipIfUnavailable();
        await using var services = PostgresTestDatabase.CreateServices(database.RequiredSettings.AppConfiguration());
        await using var scope = services.CreateAsyncScope();

        var status = await scope.ServiceProvider.GetRequiredService<IDatabaseStatusProbe>().GetStatusAsync(Ct);

        Assert.True(status.IsReachable);
        Assert.Empty(status.PendingMigrations);
        Assert.Equal(scope.ServiceProvider.GetRequiredService<AppDbContext>().Database.GetMigrations().Count(), status.AppliedMigrationCount);
    }

    [Fact]
    public async Task Unreachable_database_is_classified_as_unavailable_without_details()
    {
        var settings = new Dictionary<string, string?>
        {
            ["Database:Host"] = "127.0.0.1",
            ["Database:Port"] = "1",
            ["Database:Database"] = "nowhere",
            ["Database:Username"] = "nobody",
            ["Database:Password"] = "irrelevant-placeholder",
            ["Database:SslMode"] = "Disable",
            ["Database:ConnectionTimeoutSeconds"] = "3",
            ["Database:MinPoolSize"] = "0",
        };
        await using var services = PostgresTestDatabase.CreateServices(settings);
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        var exception = await Assert.ThrowsAnyAsync<Exception>(() => db.Database.OpenConnectionAsync(Ct));
        var failure = scope.ServiceProvider.GetRequiredService<IDatabaseErrorClassifier>().Classify(exception);
        var status = await scope.ServiceProvider.GetRequiredService<IDatabaseStatusProbe>().GetStatusAsync(Ct);

        Assert.True(failure?.Kind == DatabaseFailureKind.Unavailable, $"Expected Unavailable but got {failure?.Kind.ToString() ?? "null"} for {exception.GetType().FullName}.");
        Assert.False(status.IsReachable);
        Assert.Equal("NETWORK", status.FailureCode);
    }

    [Fact]
    public async Task A_wrong_password_is_unavailable_and_neither_the_password_nor_the_user_reaches_the_status_report()
    {
        database.SkipIfUnavailable();
        var configuration = database.RequiredSettings.AppConfiguration();
        configuration["Database:Password"] = "definitely-not-the-password";
        await using var services = PostgresTestDatabase.CreateServices(configuration);
        await using var scope = services.CreateAsyncScope();

        var status = await scope.ServiceProvider.GetRequiredService<IDatabaseStatusProbe>().GetStatusAsync(Ct);

        Assert.False(status.IsReachable);
        Assert.Equal("SQLSTATE 28P01", status.FailureCode);
        Assert.DoesNotContain("definitely-not-the-password", status.FailureCode, StringComparison.Ordinal);
        var failure = await Assert.ThrowsAnyAsync<Exception>(() => scope.ServiceProvider.GetRequiredService<AppDbContext>().Database.OpenConnectionAsync(Ct));
        Assert.Equal(DatabaseFailureKind.Unavailable, scope.ServiceProvider.GetRequiredService<IDatabaseErrorClassifier>().Classify(failure)?.Kind);
    }

    private async Task<List<string>> TablePrivilegesAsync(string role)
    {
        await using var owner = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await owner.OpenAsync(Ct);
        await using var command = owner.CreateCommand();
        command.CommandText =
            "SELECT c.relname || ':' || a.privilege_type FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
            "CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) a " +
            "JOIN pg_catalog.pg_roles g ON g.oid = a.grantee " +
            "WHERE n.nspname = 'cicek' AND c.relkind IN ('r', 'p') AND g.rolname = @role";
        command.Parameters.AddWithValue("role", role);
        var results = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(Ct);
        while (await reader.ReadAsync(Ct))
        {
            results.Add(reader.GetString(0));
        }

        return [.. results.Order(StringComparer.Ordinal)];
    }

    private async Task<List<string>> QueryOwnerAsync(string sql)
    {
        await using var owner = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await owner.OpenAsync(Ct);
        await using var command = owner.CreateCommand();
        command.CommandText = sql;
        var results = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(Ct);
        while (await reader.ReadAsync(Ct))
        {
            results.Add(reader.GetString(0));
        }

        return results;
    }

    private async Task ExecuteOwnerAsync(string sql)
    {
        await using var owner = new NpgsqlConnection(database.RequiredSettings.OwnerConnectionString());
        await owner.OpenAsync(Ct);
        await using var command = owner.CreateCommand();
        command.CommandText = sql;
        await command.ExecuteNonQueryAsync(Ct);
    }
}
