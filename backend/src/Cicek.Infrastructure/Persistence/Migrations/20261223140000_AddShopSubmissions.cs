using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Cicek.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddShopSubmissions : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // The new foreign keys lock shp_shops and idn_users until the migration commits: fail fast instead of stalling
            // live traffic behind a long transaction. Transaction-local, so it ends with the migration.
            migrationBuilder.Sql("SET LOCAL lock_timeout = '15s';");

            migrationBuilder.CreateTable(
                name: "shp_shop_submissions",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    applicant_user_id = table.Column<Guid>(type: "uuid", nullable: false),
                    shop_id = table.Column<Guid>(type: "uuid", nullable: false),
                    kind = table.Column<string>(type: "character varying(16)", unicode: false, maxLength: 16, nullable: false, collation: "C"),
                    submitted_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_shp_shop_submissions", x => x.id);
                    table.CheckConstraint("ck_shp_shop_submissions_kind", "KIND IN ('Application', 'Resubmission')");
                    table.ForeignKey(
                        name: "fk_shp_shop_submissions_idn_users_applicant_user_id",
                        column: x => x.applicant_user_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_shp_shop_submissions_shp_shops_shop_id",
                        column: x => x.shop_id,
                        principalSchema: "cicek",
                        principalTable: "shp_shops",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            // Backfill of the one history that is reliably known: the original application of an existing shop. Shop.Apply is the only
            // path that creates a shop, and it creates the Owner membership in the same step with the same timestamp; there is no
            // ownership transfer or member-add path, so for a shop with exactly one Owner member that member is the applicant and
            // created_at is the submission time. NOT backfilled (nothing is guessed): shops without an Owner member, shops with more
            // than one Owner member (only possible by manual SQL; the applicant would be ambiguous), and the three sample shops of the
            // development-only demo seeder (that is provisioning, not an application; the seeder refuses to run in Production).
            // Resubmissions before this migration left no trace and are NOT reconstructed. Only INSERT ... SELECT: existing rows are
            // never changed, and the NOT EXISTS makes a repeated run insert nothing. Runs after the table exists, in the migration
            // transaction. The foreign keys briefly block concurrent writes to shp_shops and idn_users; deploy with the previous API
            // version stopped, otherwise a shop created while the migration runs could be missed (a repeated run would add it).
            migrationBuilder.Sql(
                """
                INSERT INTO cicek.shp_shop_submissions (id, applicant_user_id, shop_id, kind, submitted_at)
                SELECT gen_random_uuid(), m.user_id, s.id, 'Application', s.created_at
                  FROM cicek.shp_shops s
                  JOIN cicek.shp_shop_members m ON m.shop_id = s.id AND m.role = 'Owner'
                  JOIN cicek.idn_users u ON u.id = m.user_id
                 WHERE (SELECT count(*) FROM cicek.shp_shop_members o WHERE o.shop_id = s.id AND o.role = 'Owner') = 1
                   AND NOT (s.slug IN ('demo-baki-gul-evi', 'demo-nargiz-cicek', 'demo-xazar-buket')
                            AND u.normalized_email IN ('DEMO.FLORIST1@EXAMPLE.TEST', 'DEMO.FLORIST2@EXAMPLE.TEST', 'DEMO.FLORIST3@EXAMPLE.TEST'))
                   AND NOT EXISTS (SELECT 1 FROM cicek.shp_shop_submissions x WHERE x.shop_id = s.id AND x.kind = 'Application')
                """);
            migrationBuilder.CreateIndex(
                name: "ix_shp_shop_submissions_applicant_user_id_submitted_at",
                schema: "cicek",
                table: "shp_shop_submissions",
                columns: new[] { "applicant_user_id", "submitted_at" });

            migrationBuilder.CreateIndex(
                name: "ix_shp_shop_submissions_shop_id",
                schema: "cicek",
                table: "shp_shop_submissions",
                column: "shop_id");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            // DESTRUCTIVE: dropping the table destroys the whole submission history (the rolling quota would restart from zero).
            // It is not a production recovery strategy; never run it against an existing environment.
            migrationBuilder.DropTable(
                name: "shp_shop_submissions",
                schema: "cicek");
        }
    }
}
