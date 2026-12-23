# PostgreSQL Database Guide

Audience: developers and DBAs working on the Çiçek backend. The database moved from Oracle to PostgreSQL in Stage 8.1c; the Oracle-era decisions ([ADR-0009](adr/0009-oracle-database.md), [ADR-0010](adr/0010-plsql-usage-policy.md)) are superseded by this guide. The last Oracle-based revision of the repository is the annotated tag `oracle-final`.

## 1. Supported versions

| Component | Version |
|---|---|
| PostgreSQL | **18** (official `postgres:18` image in Compose and CI). Production: a supported 18.x minor release. |
| Npgsql.EntityFrameworkCore.PostgreSQL / Npgsql | 10.0.4 |
| EF Core (runtime and `dotnet-ef` tool) | 10.0.16 |
| .NET | 10 LTS |

The server encoding must be UTF-8 (required for Azerbaijani text). Text columns use the binary `"C"` collation, so comparisons and ordering are by code point, independent of the server's locale. Azerbaijani-aware ordering (ICU) is a separate, deferred decision.

## 2. Roles and privileges

| Role | Login | Purpose |
|---|---|---|
| `cicek_owner` | no | Owns the schema `cicek` and every object in it. Nobody logs in as the owner. |
| `cicek_migrator` | yes | Member of `cicek_owner`. The DbMigrator connects as this login and assumes the owner (`Database:Role=cicek_owner`, sent as the startup option `-c role=cicek_owner`). It refuses to run if the effective role is not the owner. |
| `cicek_app_role` | no | Carries the runtime privileges. |
| `cicek_app` | yes | Member of `cicek_app_role`. The API runs as this login. Cannot create, alter or drop anything. |

None of the roles is a superuser, may create databases or roles, replicate, or bypass row-level security. `PUBLIC` holds no privilege on the database or on the schemas `cicek` and `public`; the runtime login resolves unqualified names in `cicek` only (`search_path`).

Runtime privileges are synchronized by the DbMigrator after every migration run (`SchemaPrivilegeSynchronizer`: plain `GRANT`/`REVOKE` in one transaction, the exact policy, idempotent; the second run reports 0 changes):

- `USAGE` on the schema `cicek`, never `CREATE`;
- `SELECT` only on `__ef_migrations_history`;
- `SELECT` and `INSERT` only on `aud_audit_entries`, `ord_order_status_history` and `shp_shop_submissions` (append-only, including no `TRUNCATE`; the last one is the shop application history behind the per-applicant limits. This protects against the runtime role only, not against the database owner. Deploy in order: migrate, then synchronise privileges. The migration's `Down` drops the table and destroys that history: it is not a recovery strategy);
- `SELECT`, `INSERT`, `UPDATE`, `DELETE` on every other table.

No stored code (PL/pgSQL) is used; business rules live in the application and in `CHECK` constraints.

### Provisioning (once per database, by a PostgreSQL administrator)

`db/bootstrap/postgresql/provision.sql` creates the roles, revokes the default `PUBLIC` privileges and creates the schema. The two login passwords are psql variables, so they never appear in the script text:

```bash
psql -v ON_ERROR_STOP=1 -d cicek <<'SQL'
\set migrator_password '<migrator password>'
\set app_password '<runtime password>'
\i db/bootstrap/postgresql/provision.sql
SQL
```

The Compose stack runs the same script through `deploy/postgres/initdb/01_provision_cicek.sh` the first time the data directory is created. CI runs it against the service container. For tests use a database whose name ends in `_test`; the fixture refuses anything else.

## 3. Connection configuration

Configuration section `Database` (environment variables use `__`, e.g. `Database__Password`):

| Key | API (runtime) | DbMigrator | Notes |
|---|---|---|---|
| `Host` / `Port` | `localhost` / `5432` | same | |
| `Database` | `cicek` | same | |
| `Username` | `cicek_app` | `cicek_migrator` | |
| `Password` | secret | secret | user-secrets (dev), environment or secret manager (prod). **Never in appsettings.** |
| `Role` | *(empty)* | `cicek_owner` | Role assumed after login. Lower-case identifier only. |
| `SslMode` | `Require` | same | `Disable`, `Allow`, `Prefer`, `Require`, `VerifyCA`, `VerifyFull`. Defaults to `Require`; production should use `VerifyFull`. Local development against a server without TLS must set `Database__SslMode=Disable` explicitly (as the Compose stack and the tests do). |
| `MinPoolSize` / `MaxPoolSize` | 0 / 50 | | Npgsql pool per process |
| `ConnectionTimeoutSeconds` | 15 | | |
| `CommandTimeoutSeconds` | 30 | | |
| `ConnectionLifetimeSeconds` | 1800 | | Recycles pooled connections (failover, firewalls) |

The connection string is built with `NpgsqlConnectionStringBuilder`, so values cannot inject attributes. It always sets `Search Path=cicek`, `Include Error Detail=false` and `Persist Security Info=false`. Credentials never appear in logs or status output.

**Startup behaviour:** missing settings fail fast with a validation error naming the key. An unreachable database does **not** stop the API: `/health/live` stays 200, `/health/ready` returns 503, and the log reports the SQLSTATE (or `NETWORK`) and which settings to check. Requests that need the database return a generic 503 with `Retry-After`.

## 4. Schema and migrations

- EF Core migrations live in `backend/src/Cicek.Infrastructure/Persistence/Migrations` and are committed. The baseline `InitialCreate` replaced the Oracle migration history; no Oracle data is migrated.
- All objects live in schema `cicek` and use lower-case snake-case names of at most 63 bytes (longer names are shortened with a hash suffix). Module prefixes: `idn_` Identity, `cat_` catalogue, `ord_` ordering, and so on.
- Type rules (enforced by `ModelConventionTests`): `uuid` keys; every string has a max length and the `"C"` collation; `numeric(19,4)` money; `timestamp with time zone` for instants (UTC only, microsecond precision; the provider rejects other offsets); `date` for dates; `boolean`; no `DateTime`; app-managed `bigint` `row_version` concurrency token (not `xmin`).
- Empty string and `NULL` are different values in PostgreSQL. The domain still stores `null` for blank optional text (`Guard.OptionalText`), so there is exactly one representation of "absent".
- Financial invariants are also `CHECK` constraints (`ck_ord_orders_total`, `ck_ord_orders_commission_split`, `ck_cat_products_stock`).

### Commands (from `backend/`)

```bash
dotnet tool restore
# Add a migration (no database needed; the startup project supplies the design-time services):
dotnet ef migrations add <Name> --project src/Cicek.Infrastructure --startup-project src/Cicek.DbMigrator --output-dir Persistence/Migrations
# Inspect the SQL before applying (review every migration):
dotnet ef migrations script <From> <To> --project src/Cicek.Infrastructure --startup-project src/Cicek.DbMigrator -o migration.sql
# Apply (as owner) + sync runtime grants + seed roles:
dotnet run --project src/Cicek.DbMigrator -- migrate
dotnet run --project src/Cicek.DbMigrator -- status
# Administrator account (password via environment variable, never as an argument):
CICEK_ADMIN_PASSWORD=... dotnet run --project src/Cicek.DbMigrator -- create-admin --email admin@example.com
```

Do **not** use `dotnet ef database update`: it skips the grant synchronization, so the runtime login would lack privileges on new tables.

### Safety rules

- The API never applies migrations at startup.
- PostgreSQL DDL is transactional, so a failed migration normally leaves nothing behind. Still review the `migrations script` output before production, and take a backup first.
- Data migrations must be `UPDATE`-guarded SQL; `UpdateData`/`DeleteData` operations are rejected by `MigrationSafetyTests`.
- Destructive changes (dropping or narrowing columns) need an expand/contract plan: add the new column, backfill, switch code, drop in a later release.
- Prefer roll-forward migrations; a data-losing `Down()` must never run in production without a backup.

## 5. Transactions and concurrency conventions

- Default isolation (`READ COMMITTED`) is used. Whole units of work are never retried automatically (no EF retry strategy): a retried request may already have committed.
- One `SaveChanges` is one transaction. PostgreSQL aborts the whole transaction after any error, so a use case that retries starts a fresh transaction after clearing the change tracker.
- Optimistic concurrency: the `row_version` shadow column is incremented by `AppDbContext`. A conflict raises `ConcurrencyConflictException` and HTTP 409. Two concurrent refresh-token rotations: exactly one wins; replay detection is unchanged.
- Refresh-token rotation and family revocation (sign-out, confirmed replay, locked account) are serialised per family by a transaction-scoped advisory lock (`pg_advisory_xact_lock`, key derived in SQL from the family id, taken as its own statement at the start of an explicit `READ COMMITTED` transaction, with a `lock_timeout`). A revocation therefore always sees a successor created a moment earlier, and it either commits or fails: a failure is raised to the caller (never reported as revoked) and the lock is released with the transaction. A lock timeout (SQLSTATE `55P03`) is classified as transient contention (HTTP 503).
- External systems (payment, courier) are never part of a database transaction.

### Error translation (Infrastructure → API)

| SQLSTATE | Classification | HTTP |
|---|---|---|
| 23505 | UniqueViolation | 409 `conflict.duplicate` |
| 23503 | ReferenceViolation | 409 `conflict.reference` |
| 40P01, 40001 | TransientContention | 503 `service.busy` |
| 08xxx connection classes, 28000, 28P01, 53300, 57P01/57P02/57P03, 57014, network/timeout exceptions | Unavailable | 503 `service.unavailable` |
| P0001 with a `module.code:` message prefix | ApplicationRule | 422 with the contract code |
| EF concurrency exception | ConcurrencyConflict | 409 `conflict.concurrent_update` |
| anything else (including 23502, 23514, 25P02, 42xxx) | Unknown | 500 `server.error` |

Responses never include provider messages, SQL, object names or connection details.

## 6. Development and testing setup

**Docker:** `deploy/docker-compose.yml` runs the official `postgres:18` image on host port **5433** with the named volume `postgres-data` (data directory `/var/lib/postgresql`, as required by the 18 image layout). The init script provisions the roles on first creation; the health check gates the migrator, which gates the API. See the README for the commands. Never use `docker compose down -v` unless you intend to erase the data.

**Tests:** `Cicek.Infrastructure.Tests` and `Cicek.Api.Tests` run against a real PostgreSQL database. Provision a database named `<something>_test` with the script above, then configure the tests with user-secrets id `cicek-tests-dev` or environment variables:

```bash
dotnet user-secrets set TestDatabase:MigratorPassword <pwd> --id cicek-tests-dev
dotnet user-secrets set TestDatabase:AppPassword <pwd> --id cicek-tests-dev
dotnet user-secrets set TestDatabase:Database cicek_test --id cicek-tests-dev
# optional: TestDatabase:Host (default localhost), TestDatabase:Port (default 5432)
```

The fixture takes a cross-process lock, drops and recreates the schema `cicek` (guarded by the `_test` name check), then runs the production `DatabaseDeployment`. Database tests are **skipped** (not passed) when no test database is configured; CI always configures one. In-memory or SQLite databases are not used as evidence of PostgreSQL behaviour.

## 7. Backup and recovery considerations

- Production: base backups plus continuous WAL archiving (point-in-time recovery); test restores regularly. `pg_dump` is useful for copying environments but is not a substitute.
- Take a backup or restore point immediately before production migrations.
- Financial and audit records are never hard-deleted ([ARCHITECTURE](ARCHITECTURE.md) §3); retention periods per market remain an open question.
- Rollback to the Oracle-based revision means checking out the `oracle-final` tag with the preserved Oracle database and volumes; no data flows back from PostgreSQL.
- Image pinning (immutable digests) and production reproducibility of the database image are Stage 8.4 considerations; local and CI stacks intentionally follow the floating `postgres:18` tag.

## 8. Deferred production considerations

These are intentionally not part of the migration and must be settled before any production deployment:

- **TLS:** use SslMode=VerifyFull with a trusted CA against the production server (local and CI stacks use Disable).
- **Images:** pin database and application images by immutable digest.
- **Access:** restrict network and role access to the production database (for example revoke `CONNECT` on unused databases, limit the migrator role to deployment time).
- **Backups:** validate backup and point-in-time recovery with a real restore test.
- **Connection pooling:** if PgBouncer is introduced, verify compatibility with the ole startup option used by the migrator.
- **Staging:** run a full-stack verification in a production-like staging environment.
