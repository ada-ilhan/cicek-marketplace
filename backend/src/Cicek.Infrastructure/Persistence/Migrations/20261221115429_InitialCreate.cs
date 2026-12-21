using System;
using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql.EntityFrameworkCore.PostgreSQL.Metadata;

#nullable disable

#pragma warning disable CA1814 // Prefer jagged arrays over multidimensional

namespace Cicek.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class InitialCreate : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.EnsureSchema(
                name: "cicek");

            migrationBuilder.CreateTable(
                name: "aud_audit_entries",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    actor_user_id = table.Column<Guid>(type: "uuid", nullable: true),
                    action = table.Column<string>(type: "character varying(100)", unicode: false, maxLength: 100, nullable: false, collation: "C"),
                    entity_type = table.Column<string>(type: "character varying(64)", unicode: false, maxLength: 64, nullable: false, collation: "C"),
                    entity_id = table.Column<string>(type: "character varying(64)", unicode: false, maxLength: 64, nullable: false, collation: "C"),
                    details = table.Column<string>(type: "character varying(1000)", maxLength: 1000, nullable: true, collation: "C"),
                    occurred_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_aud_audit_entries", x => x.id);
                });

            migrationBuilder.CreateTable(
                name: "cat_categories",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    name = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    slug = table.Column<string>(type: "character varying(100)", unicode: false, maxLength: 100, nullable: false, collation: "C"),
                    parent_id = table.Column<Guid>(type: "uuid", nullable: true),
                    sort_order = table.Column<int>(type: "integer", nullable: false),
                    is_active = table.Column<bool>(type: "boolean", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_cat_categories", x => x.id);
                    table.ForeignKey(
                        name: "fk_cat_categories_cat_categories_parent_id",
                        column: x => x.parent_id,
                        principalSchema: "cicek",
                        principalTable: "cat_categories",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "idn_roles",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    name = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    normalized_name = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    concurrency_stamp = table.Column<string>(type: "character varying(64)", unicode: false, maxLength: 64, nullable: true, collation: "C")
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_idn_roles", x => x.id);
                });

            migrationBuilder.CreateTable(
                name: "idn_users",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    user_name = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    normalized_user_name = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    email = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    normalized_email = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    email_confirmed = table.Column<bool>(type: "boolean", nullable: false),
                    password_hash = table.Column<string>(type: "character varying(512)", unicode: false, maxLength: 512, nullable: true, collation: "C"),
                    security_stamp = table.Column<string>(type: "character varying(64)", unicode: false, maxLength: 64, nullable: true, collation: "C"),
                    concurrency_stamp = table.Column<string>(type: "character varying(64)", unicode: false, maxLength: 64, nullable: true, collation: "C"),
                    phone_number = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: true, collation: "C"),
                    phone_number_confirmed = table.Column<bool>(type: "boolean", nullable: false),
                    two_factor_enabled = table.Column<bool>(type: "boolean", nullable: false),
                    lockout_end = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    lockout_enabled = table.Column<bool>(type: "boolean", nullable: false),
                    access_failed_count = table.Column<int>(type: "integer", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_idn_users", x => x.id);
                });

            migrationBuilder.CreateTable(
                name: "shp_shops",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    name = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    normalized_name = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    slug = table.Column<string>(type: "character varying(100)", unicode: false, maxLength: 100, nullable: false, collation: "C"),
                    description = table.Column<string>(type: "character varying(2000)", maxLength: 2000, nullable: true, collation: "C"),
                    contact_email = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: false, collation: "C"),
                    contact_phone = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: false, collation: "C"),
                    address_line = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false, collation: "C"),
                    district = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    city = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    postal_code = table.Column<string>(type: "character varying(16)", unicode: false, maxLength: 16, nullable: true, collation: "C"),
                    image_url = table.Column<string>(type: "character varying(1000)", unicode: false, maxLength: 1000, nullable: true, collation: "C"),
                    status = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: false, collation: "C"),
                    status_reason = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true, collation: "C"),
                    commission_rate_bps = table.Column<int>(type: "integer", nullable: true),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    approved_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    row_version = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_shp_shops", x => x.id);
                    table.CheckConstraint("ck_shp_shops_commission", "COMMISSION_RATE_BPS IS NULL OR COMMISSION_RATE_BPS BETWEEN 0 AND 10000");
                    table.CheckConstraint("ck_shp_shops_status", "STATUS IN ('PendingApproval', 'Active', 'Inactive', 'Suspended', 'Rejected')");
                });

            migrationBuilder.CreateTable(
                name: "idn_role_claims",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<int>(type: "integer", nullable: false)
                        .Annotation("Npgsql:ValueGenerationStrategy", NpgsqlValueGenerationStrategy.IdentityByDefaultColumn),
                    role_id = table.Column<Guid>(type: "uuid", nullable: false),
                    claim_type = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    claim_value = table.Column<string>(type: "character varying(1024)", maxLength: 1024, nullable: true, collation: "C")
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_idn_role_claims", x => x.id);
                    table.ForeignKey(
                        name: "fk_idn_role_claims_idn_roles_role_id",
                        column: x => x.role_id,
                        principalSchema: "cicek",
                        principalTable: "idn_roles",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "crt_carts",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    customer_id = table.Column<Guid>(type: "uuid", nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    row_version = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_crt_carts", x => x.id);
                    table.ForeignKey(
                        name: "fk_crt_carts_idn_users_customer_id",
                        column: x => x.customer_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "idn_refresh_sessions",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    user_id = table.Column<Guid>(type: "uuid", nullable: false),
                    family_id = table.Column<Guid>(type: "uuid", nullable: false),
                    token_hash = table.Column<string>(type: "character(64)", unicode: false, fixedLength: true, maxLength: 64, nullable: false, collation: "C"),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    expires_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    family_expires_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    revoked_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    revocation_reason = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: true, collation: "C"),
                    replaced_by_session_id = table.Column<Guid>(type: "uuid", nullable: true),
                    row_version = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_idn_refresh_sessions", x => x.id);
                    table.CheckConstraint("ck_idn_refresh_sessions_reason", "REVOCATION_REASON IS NULL OR REVOCATION_REASON IN ('Rotated', 'LoggedOut', 'ReuseDetected', 'AdministrativeAction')");
                    table.ForeignKey(
                        name: "fk_idn_refresh_sessions_idn_users_user_id",
                        column: x => x.user_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "idn_user_claims",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<int>(type: "integer", nullable: false)
                        .Annotation("Npgsql:ValueGenerationStrategy", NpgsqlValueGenerationStrategy.IdentityByDefaultColumn),
                    user_id = table.Column<Guid>(type: "uuid", nullable: false),
                    claim_type = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    claim_value = table.Column<string>(type: "character varying(1024)", maxLength: 1024, nullable: true, collation: "C")
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_idn_user_claims", x => x.id);
                    table.ForeignKey(
                        name: "fk_idn_user_claims_idn_users_user_id",
                        column: x => x.user_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "idn_user_logins",
                schema: "cicek",
                columns: table => new
                {
                    login_provider = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: false, collation: "C"),
                    provider_key = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: false, collation: "C"),
                    provider_display_name = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: true, collation: "C"),
                    user_id = table.Column<Guid>(type: "uuid", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_idn_user_logins", x => new { x.login_provider, x.provider_key });
                    table.ForeignKey(
                        name: "fk_idn_user_logins_idn_users_user_id",
                        column: x => x.user_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "idn_user_roles",
                schema: "cicek",
                columns: table => new
                {
                    user_id = table.Column<Guid>(type: "uuid", nullable: false),
                    role_id = table.Column<Guid>(type: "uuid", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_idn_user_roles", x => new { x.user_id, x.role_id });
                    table.ForeignKey(
                        name: "fk_idn_user_roles_idn_roles_role_id",
                        column: x => x.role_id,
                        principalSchema: "cicek",
                        principalTable: "idn_roles",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "fk_idn_user_roles_idn_users_user_id",
                        column: x => x.user_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "idn_user_tokens",
                schema: "cicek",
                columns: table => new
                {
                    user_id = table.Column<Guid>(type: "uuid", nullable: false),
                    login_provider = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: false, collation: "C"),
                    name = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: false, collation: "C"),
                    value = table.Column<string>(type: "character varying(2000)", maxLength: 2000, nullable: true, collation: "C")
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_idn_user_tokens", x => new { x.user_id, x.login_provider, x.name });
                    table.ForeignKey(
                        name: "fk_idn_user_tokens_idn_users_user_id",
                        column: x => x.user_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "ord_checkouts",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    customer_id = table.Column<Guid>(type: "uuid", nullable: false),
                    idempotency_key = table.Column<string>(type: "character varying(64)", unicode: false, maxLength: 64, nullable: false, collation: "C"),
                    currency_code = table.Column<string>(type: "character(3)", unicode: false, fixedLength: true, maxLength: 3, nullable: false, collation: "C"),
                    total_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_ord_checkouts", x => x.id);
                    table.CheckConstraint("ck_ord_checkouts_currency", "CURRENCY_CODE IN ('TRY', 'EUR', 'USD', 'GBP', 'AZN')");
                    table.ForeignKey(
                        name: "fk_ord_checkouts_idn_users_customer_id",
                        column: x => x.customer_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "cat_products",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    shop_id = table.Column<Guid>(type: "uuid", nullable: false),
                    category_id = table.Column<Guid>(type: "uuid", nullable: false),
                    name = table.Column<string>(type: "character varying(150)", maxLength: 150, nullable: false, collation: "C"),
                    normalized_name = table.Column<string>(type: "character varying(150)", maxLength: 150, nullable: false, collation: "C"),
                    description = table.Column<string>(type: "character varying(2000)", maxLength: 2000, nullable: true, collation: "C"),
                    price_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    currency_code = table.Column<string>(type: "character(3)", unicode: false, fixedLength: true, maxLength: 3, nullable: false, collation: "C"),
                    stock_quantity = table.Column<int>(type: "integer", nullable: false),
                    status = table.Column<string>(type: "character varying(16)", unicode: false, maxLength: 16, nullable: false, collation: "C"),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    row_version = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_cat_products", x => x.id);
                    table.CheckConstraint("ck_cat_products_currency", "CURRENCY_CODE IN ('TRY', 'EUR', 'USD', 'GBP', 'AZN')");
                    table.CheckConstraint("ck_cat_products_price", "PRICE_AMOUNT > 0");
                    table.CheckConstraint("ck_cat_products_status", "STATUS IN ('Active', 'Inactive')");
                    table.CheckConstraint("ck_cat_products_stock", "STOCK_QUANTITY >= 0");
                    table.ForeignKey(
                        name: "fk_cat_products_cat_categories_category_id",
                        column: x => x.category_id,
                        principalSchema: "cicek",
                        principalTable: "cat_categories",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_cat_products_shp_shops_shop_id",
                        column: x => x.shop_id,
                        principalSchema: "cicek",
                        principalTable: "shp_shops",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "med_images",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    shop_id = table.Column<Guid>(type: "uuid", nullable: false),
                    storage_key = table.Column<string>(type: "character varying(100)", unicode: false, maxLength: 100, nullable: false, collation: "C"),
                    content_type = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: false, collation: "C"),
                    size_bytes = table.Column<long>(type: "bigint", nullable: false),
                    uploaded_by_user_id = table.Column<Guid>(type: "uuid", nullable: false),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_med_images", x => x.id);
                    table.CheckConstraint("ck_med_images_size", "SIZE_BYTES > 0");
                    table.ForeignKey(
                        name: "fk_med_images_shp_shops_shop_id",
                        column: x => x.shop_id,
                        principalSchema: "cicek",
                        principalTable: "shp_shops",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "shp_shop_members",
                schema: "cicek",
                columns: table => new
                {
                    shop_id = table.Column<Guid>(type: "uuid", nullable: false),
                    user_id = table.Column<Guid>(type: "uuid", nullable: false),
                    role = table.Column<string>(type: "character varying(16)", unicode: false, maxLength: 16, nullable: false, collation: "C"),
                    added_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_shp_shop_members", x => new { x.shop_id, x.user_id });
                    table.CheckConstraint("ck_shp_shop_members_role", "ROLE IN ('Owner', 'Staff')");
                    table.ForeignKey(
                        name: "fk_shp_shop_members_idn_users_user_id",
                        column: x => x.user_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_shp_shop_members_shp_shops_shop_id",
                        column: x => x.shop_id,
                        principalSchema: "cicek",
                        principalTable: "shp_shops",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "ord_orders",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    order_number = table.Column<string>(type: "character varying(15)", unicode: false, maxLength: 15, nullable: false, collation: "C"),
                    checkout_id = table.Column<Guid>(type: "uuid", nullable: false),
                    customer_id = table.Column<Guid>(type: "uuid", nullable: false),
                    shop_id = table.Column<Guid>(type: "uuid", nullable: false),
                    shop_name = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    status = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: false, collation: "C"),
                    currency_code = table.Column<string>(type: "character(3)", unicode: false, fixedLength: true, maxLength: 3, nullable: false, collation: "C"),
                    subtotal_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    delivery_fee_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    discount_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    total_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    commission_rate_bps = table.Column<int>(type: "integer", nullable: false),
                    commission_base_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    commission_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    shop_earnings_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    refund_due_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    recipient_name = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    recipient_phone = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: false, collation: "C"),
                    address_line = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false, collation: "C"),
                    district = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    city = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false, collation: "C"),
                    postal_code = table.Column<string>(type: "character varying(16)", unicode: false, maxLength: 16, nullable: true, collation: "C"),
                    delivery_date = table.Column<DateOnly>(type: "date", nullable: false),
                    gift_message = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true, collation: "C"),
                    payment_reference = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: true, collation: "C"),
                    cancellation_reason = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true, collation: "C"),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    paid_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    completed_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    row_version = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_ord_orders", x => x.id);
                    table.CheckConstraint("ck_ord_orders_amounts", "SUBTOTAL_AMOUNT >= 0 AND DELIVERY_FEE_AMOUNT >= 0 AND DISCOUNT_AMOUNT >= 0 AND COMMISSION_AMOUNT >= 0 AND REFUND_DUE_AMOUNT BETWEEN 0 AND TOTAL_AMOUNT");
                    table.CheckConstraint("ck_ord_orders_commission_rate", "COMMISSION_RATE_BPS BETWEEN 0 AND 10000");
                    table.CheckConstraint("ck_ord_orders_commission_split", "COMMISSION_AMOUNT + SHOP_EARNINGS_AMOUNT = COMMISSION_BASE_AMOUNT");
                    table.CheckConstraint("ck_ord_orders_currency", "CURRENCY_CODE IN ('TRY', 'EUR', 'USD', 'GBP', 'AZN')");
                    table.CheckConstraint("ck_ord_orders_status", "STATUS IN ('PendingPayment', 'Paid', 'Accepted', 'Preparing', 'ReadyForDelivery', 'Delivered', 'Cancelled', 'Rejected', 'Expired')");
                    table.CheckConstraint("ck_ord_orders_total", "TOTAL_AMOUNT = SUBTOTAL_AMOUNT + DELIVERY_FEE_AMOUNT - DISCOUNT_AMOUNT");
                    table.ForeignKey(
                        name: "fk_ord_orders_idn_users_customer_id",
                        column: x => x.customer_id,
                        principalSchema: "cicek",
                        principalTable: "idn_users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_ord_orders_ord_checkouts_checkout_id",
                        column: x => x.checkout_id,
                        principalSchema: "cicek",
                        principalTable: "ord_checkouts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_ord_orders_shp_shops_shop_id",
                        column: x => x.shop_id,
                        principalSchema: "cicek",
                        principalTable: "shp_shops",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "cat_product_images",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    product_id = table.Column<Guid>(type: "uuid", nullable: false),
                    url = table.Column<string>(type: "character varying(1000)", unicode: false, maxLength: 1000, nullable: false, collation: "C"),
                    alt_text = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: true, collation: "C"),
                    sort_order = table.Column<int>(type: "integer", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_cat_product_images", x => x.id);
                    table.ForeignKey(
                        name: "fk_cat_product_images_cat_products_product_id",
                        column: x => x.product_id,
                        principalSchema: "cicek",
                        principalTable: "cat_products",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "crt_cart_items",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    cart_id = table.Column<Guid>(type: "uuid", nullable: false),
                    product_id = table.Column<Guid>(type: "uuid", nullable: false),
                    quantity = table.Column<int>(type: "integer", nullable: false),
                    added_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_crt_cart_items", x => x.id);
                    table.CheckConstraint("ck_crt_cart_items_quantity", "QUANTITY BETWEEN 1 AND 20");
                    table.ForeignKey(
                        name: "fk_crt_cart_items_cat_products_product_id",
                        column: x => x.product_id,
                        principalSchema: "cicek",
                        principalTable: "cat_products",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "fk_crt_cart_items_crt_carts_cart_id",
                        column: x => x.cart_id,
                        principalSchema: "cicek",
                        principalTable: "crt_carts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "ord_order_items",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    order_id = table.Column<Guid>(type: "uuid", nullable: false),
                    product_id = table.Column<Guid>(type: "uuid", nullable: false),
                    product_name = table.Column<string>(type: "character varying(150)", maxLength: 150, nullable: false, collation: "C"),
                    unit_price_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false),
                    quantity = table.Column<int>(type: "integer", nullable: false),
                    line_total_amount = table.Column<decimal>(type: "numeric(19,4)", precision: 19, scale: 4, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_ord_order_items", x => x.id);
                    table.CheckConstraint("ck_ord_order_items_line_total", "LINE_TOTAL_AMOUNT = UNIT_PRICE_AMOUNT * QUANTITY");
                    table.CheckConstraint("ck_ord_order_items_quantity", "QUANTITY > 0");
                    table.ForeignKey(
                        name: "fk_ord_order_items_cat_products_product_id",
                        column: x => x.product_id,
                        principalSchema: "cicek",
                        principalTable: "cat_products",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_ord_order_items_ord_orders_order_id",
                        column: x => x.order_id,
                        principalSchema: "cicek",
                        principalTable: "ord_orders",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "ord_order_status_history",
                schema: "cicek",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    order_id = table.Column<Guid>(type: "uuid", nullable: false),
                    from_status = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: true, collation: "C"),
                    to_status = table.Column<string>(type: "character varying(32)", unicode: false, maxLength: 32, nullable: false, collation: "C"),
                    actor = table.Column<string>(type: "character varying(16)", unicode: false, maxLength: 16, nullable: false, collation: "C"),
                    actor_user_id = table.Column<Guid>(type: "uuid", nullable: true),
                    reason = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true, collation: "C"),
                    occurred_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_ord_order_status_history", x => x.id);
                    table.CheckConstraint("ck_ord_order_status_history_actor", "ACTOR IN ('Customer', 'Shop', 'Administrator', 'System')");
                    table.CheckConstraint("ck_ord_order_status_history_from", "FROM_STATUS IS NULL OR FROM_STATUS IN ('PendingPayment', 'Paid', 'Accepted', 'Preparing', 'ReadyForDelivery', 'Delivered', 'Cancelled', 'Rejected', 'Expired')");
                    table.CheckConstraint("ck_ord_order_status_history_to", "TO_STATUS IN ('PendingPayment', 'Paid', 'Accepted', 'Preparing', 'ReadyForDelivery', 'Delivered', 'Cancelled', 'Rejected', 'Expired')");
                    table.ForeignKey(
                        name: "fk_ord_order_status_history_ord_orders_order_id",
                        column: x => x.order_id,
                        principalSchema: "cicek",
                        principalTable: "ord_orders",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.InsertData(
                schema: "cicek",
                table: "cat_categories",
                columns: new[] { "id", "is_active", "name", "parent_id", "slug", "sort_order" },
                values: new object[,]
                {
                    { new Guid("0199d6a0-0000-7000-8000-000000000001"), true, "Çiçəklər", null, "cicekler", 1 },
                    { new Guid("0199d6a0-0000-7000-8000-000000000002"), true, "Hədiyyələr", null, "hediyeler", 2 },
                    { new Guid("0199d6a0-0000-7000-8000-000000000011"), true, "Qızılgüllər", new Guid("0199d6a0-0000-7000-8000-000000000001"), "guller", 1 },
                    { new Guid("0199d6a0-0000-7000-8000-000000000012"), true, "Orxideyalar", new Guid("0199d6a0-0000-7000-8000-000000000001"), "orkideler", 2 },
                    { new Guid("0199d6a0-0000-7000-8000-000000000013"), true, "Buketlər", new Guid("0199d6a0-0000-7000-8000-000000000001"), "buketler", 3 },
                    { new Guid("0199d6a0-0000-7000-8000-000000000014"), true, "Qabda çiçəklər", new Guid("0199d6a0-0000-7000-8000-000000000001"), "saksi-cicekleri", 4 },
                    { new Guid("0199d6a0-0000-7000-8000-000000000021"), true, "Şokoladlar", new Guid("0199d6a0-0000-7000-8000-000000000002"), "cikolatalar", 1 },
                    { new Guid("0199d6a0-0000-7000-8000-000000000022"), true, "Hədiyyə səbətləri", new Guid("0199d6a0-0000-7000-8000-000000000002"), "hediye-sepetleri", 2 },
                    { new Guid("0199d6a0-0000-7000-8000-000000000023"), true, "Yumşaq oyuncaqlar", new Guid("0199d6a0-0000-7000-8000-000000000002"), "pelus-oyuncaklar", 3 }
                });

            migrationBuilder.CreateIndex(
                name: "ix_aud_audit_entries_entity_type_entity_id",
                schema: "cicek",
                table: "aud_audit_entries",
                columns: new[] { "entity_type", "entity_id" });

            migrationBuilder.CreateIndex(
                name: "ix_aud_audit_entries_occurred_at",
                schema: "cicek",
                table: "aud_audit_entries",
                column: "occurred_at");

            migrationBuilder.CreateIndex(
                name: "ix_cat_categories_parent_id",
                schema: "cicek",
                table: "cat_categories",
                column: "parent_id");

            migrationBuilder.CreateIndex(
                name: "ux_cat_categories_slug",
                schema: "cicek",
                table: "cat_categories",
                column: "slug",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_cat_product_images_product_id",
                schema: "cicek",
                table: "cat_product_images",
                column: "product_id");

            migrationBuilder.CreateIndex(
                name: "ix_cat_products_category_id",
                schema: "cicek",
                table: "cat_products",
                column: "category_id");

            migrationBuilder.CreateIndex(
                name: "ix_cat_products_shop_id_status",
                schema: "cicek",
                table: "cat_products",
                columns: new[] { "shop_id", "status" });

            migrationBuilder.CreateIndex(
                name: "ix_cat_products_status_category_id",
                schema: "cicek",
                table: "cat_products",
                columns: new[] { "status", "category_id" });

            migrationBuilder.CreateIndex(
                name: "ix_crt_cart_items_product_id",
                schema: "cicek",
                table: "crt_cart_items",
                column: "product_id");

            migrationBuilder.CreateIndex(
                name: "ux_crt_cart_items_cart_id_product_id",
                schema: "cicek",
                table: "crt_cart_items",
                columns: new[] { "cart_id", "product_id" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ux_crt_carts_customer_id",
                schema: "cicek",
                table: "crt_carts",
                column: "customer_id",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_idn_refresh_sessions_family_id",
                schema: "cicek",
                table: "idn_refresh_sessions",
                column: "family_id");

            migrationBuilder.CreateIndex(
                name: "ix_idn_refresh_sessions_user_id",
                schema: "cicek",
                table: "idn_refresh_sessions",
                column: "user_id");

            migrationBuilder.CreateIndex(
                name: "ux_idn_refresh_sessions_token_hash",
                schema: "cicek",
                table: "idn_refresh_sessions",
                column: "token_hash",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_idn_role_claims_role_id",
                schema: "cicek",
                table: "idn_role_claims",
                column: "role_id");

            migrationBuilder.CreateIndex(
                name: "ux_idn_roles_normalized_name",
                schema: "cicek",
                table: "idn_roles",
                column: "normalized_name",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_idn_user_claims_user_id",
                schema: "cicek",
                table: "idn_user_claims",
                column: "user_id");

            migrationBuilder.CreateIndex(
                name: "ix_idn_user_logins_user_id",
                schema: "cicek",
                table: "idn_user_logins",
                column: "user_id");

            migrationBuilder.CreateIndex(
                name: "ix_idn_user_roles_role_id",
                schema: "cicek",
                table: "idn_user_roles",
                column: "role_id");

            migrationBuilder.CreateIndex(
                name: "ix_idn_users_normalized_email",
                schema: "cicek",
                table: "idn_users",
                column: "normalized_email");

            migrationBuilder.CreateIndex(
                name: "ux_idn_users_normalized_user_name",
                schema: "cicek",
                table: "idn_users",
                column: "normalized_user_name",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_med_images_shop_id",
                schema: "cicek",
                table: "med_images",
                column: "shop_id");

            migrationBuilder.CreateIndex(
                name: "ux_med_images_storage_key",
                schema: "cicek",
                table: "med_images",
                column: "storage_key",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ux_ord_checkouts_customer_id_idempotency_key",
                schema: "cicek",
                table: "ord_checkouts",
                columns: new[] { "customer_id", "idempotency_key" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_ord_order_items_order_id",
                schema: "cicek",
                table: "ord_order_items",
                column: "order_id");

            migrationBuilder.CreateIndex(
                name: "ix_ord_order_items_product_id",
                schema: "cicek",
                table: "ord_order_items",
                column: "product_id");

            migrationBuilder.CreateIndex(
                name: "ix_ord_order_status_history_order_id",
                schema: "cicek",
                table: "ord_order_status_history",
                column: "order_id");

            migrationBuilder.CreateIndex(
                name: "ix_ord_orders_checkout_id",
                schema: "cicek",
                table: "ord_orders",
                column: "checkout_id");

            migrationBuilder.CreateIndex(
                name: "ix_ord_orders_customer_id_created_at",
                schema: "cicek",
                table: "ord_orders",
                columns: new[] { "customer_id", "created_at" });

            migrationBuilder.CreateIndex(
                name: "ix_ord_orders_shop_id_status_created_at",
                schema: "cicek",
                table: "ord_orders",
                columns: new[] { "shop_id", "status", "created_at" });

            migrationBuilder.CreateIndex(
                name: "ix_ord_orders_status_created_at",
                schema: "cicek",
                table: "ord_orders",
                columns: new[] { "status", "created_at" });

            migrationBuilder.CreateIndex(
                name: "ux_ord_orders_order_number",
                schema: "cicek",
                table: "ord_orders",
                column: "order_number",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_shp_shop_members_user_id",
                schema: "cicek",
                table: "shp_shop_members",
                column: "user_id");

            migrationBuilder.CreateIndex(
                name: "ix_shp_shops_status",
                schema: "cicek",
                table: "shp_shops",
                column: "status");

            migrationBuilder.CreateIndex(
                name: "ux_shp_shops_slug",
                schema: "cicek",
                table: "shp_shops",
                column: "slug",
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "aud_audit_entries",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "cat_product_images",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "crt_cart_items",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "idn_refresh_sessions",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "idn_role_claims",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "idn_user_claims",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "idn_user_logins",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "idn_user_roles",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "idn_user_tokens",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "med_images",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "ord_order_items",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "ord_order_status_history",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "shp_shop_members",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "crt_carts",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "idn_roles",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "cat_products",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "ord_orders",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "cat_categories",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "ord_checkouts",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "shp_shops",
                schema: "cicek");

            migrationBuilder.DropTable(
                name: "idn_users",
                schema: "cicek");
        }
    }
}
