using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Cicek.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddRefreshSessionPortal : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // Both statements below take ACCESS EXCLUSIVE on idn_refresh_sessions (adding a nullable column without a default
            // rewrites nothing; adding the check constraint scans the table once). Fail fast instead of queueing every session
            // query behind a long transaction. Transaction-local, so it ends with the migration, and only effective while the migration runs inside its transaction (the EF default: never suppress it for this migration). Deploy with the API stopped.
            migrationBuilder.Sql("SET LOCAL lock_timeout = '15s';");

            // Nullable, permanently: rows written before portal binding keep a null portal. They stay revocable, are reported as
            // invalid at refresh and are never rotated. No backfill, no default, no sentinel value, no index, no new privilege.
            migrationBuilder.AddColumn<string>(
                name: "portal",
                schema: "cicek",
                table: "idn_refresh_sessions",
                type: "character varying(16)",
                unicode: false,
                maxLength: 16,
                nullable: true,
                collation: "C");

            migrationBuilder.AddCheckConstraint(
                name: "ck_idn_refresh_sessions_portal",
                schema: "cicek",
                table: "idn_refresh_sessions",
                sql: "PORTAL IS NULL OR PORTAL IN ('customer', 'seller', 'admin')");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            // DESTRUCTIVE: dropping the column destroys the portal association of every session. It is not a production recovery
            // strategy and must never be run against an existing environment; the previous application version works unchanged
            // against the migrated schema (it ignores the column), so a rollback of the application needs no schema rollback.
            migrationBuilder.Sql("SET LOCAL lock_timeout = '15s';");

            migrationBuilder.DropCheckConstraint(
                name: "ck_idn_refresh_sessions_portal",
                schema: "cicek",
                table: "idn_refresh_sessions");

            migrationBuilder.DropColumn(
                name: "portal",
                schema: "cicek",
                table: "idn_refresh_sessions");
        }
    }
}
