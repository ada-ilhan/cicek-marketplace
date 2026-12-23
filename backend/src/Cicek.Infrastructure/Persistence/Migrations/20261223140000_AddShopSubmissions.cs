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

            // Backfill of the one history that is reliably known: the original application of every existing shop. A shop's
            // owner membership is created only together with the shop (Shop.Apply), there is no transfer path, and created_at is
            // set once, so owner = applicant and created_at = submission time. Resubmissions before this migration left no trace
            // and are NOT reconstructed. Shops without an Owner member are skipped. Only INSERT ... SELECT: existing rows are never
            // changed, and the NOT EXISTS makes a repeated run insert nothing. Runs after the table exists, in the migration
            // transaction. The foreign keys briefly block concurrent writes to shp_shops and idn_users; deploy with the previous API
            // version stopped, otherwise a shop created while the migration runs could be missed (a repeated run would add it).
            migrationBuilder.Sql(
                """
                INSERT INTO cicek.shp_shop_submissions (id, applicant_user_id, shop_id, kind, submitted_at)
                SELECT DISTINCT ON (s.id) gen_random_uuid(), m.user_id, s.id, 'Application', s.created_at
                  FROM cicek.shp_shops s
                  JOIN cicek.shp_shop_members m ON m.shop_id = s.id AND m.role = 'Owner'
                 WHERE NOT EXISTS (SELECT 1 FROM cicek.shp_shop_submissions x WHERE x.shop_id = s.id AND x.kind = 'Application')
                 ORDER BY s.id, m.added_at, m.user_id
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
