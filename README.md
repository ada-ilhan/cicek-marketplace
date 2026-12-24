# Çiçek — Flower Delivery Marketplace

| Stage | State |
|---|---|
| 1. Architecture | Documented ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)); business questions in §7 still open |
| 2. Foundation (PostgreSQL 18) | **Implemented** |
| 3. Core marketplace | **Implemented**: shops, catalogue, cart, checkout, orders, commission (no payment/courier integration) |
| MVP: customer, florist and administrator panels | **Implemented** (Azerbaijani/AZN defaults; admin at `/admin`) — see [PROJECT_STATUS.md](docs/PROJECT_STATUS.md) |
| 4+. Payment provider, courier, notifications | Not started (intentionally out of MVP scope) |

Docs: [Project status (TR)](docs/PROJECT_STATUS.md) · [MVP gap analysis (TR)](docs/MVP_GAP_ANALYSIS.md) · [Progress (TR)](docs/DEVELOPMENT_PROGRESS.md) · [Marketplace core](docs/marketplace-core.md) · [Architecture](docs/ARCHITECTURE.md) · [PostgreSQL guide](docs/postgresql-database.md) · [ADRs](docs/adr/README.md)

## Repository layout

```
backend/    ASP.NET Core API, DbMigrator, Clean Architecture projects, tests, OpenAPI document (openapi/)
frontend/   npm workspace: apps/storefront (Next.js), packages/ui, packages/api-client
db/         DBA bootstrap script (PostgreSQL roles and schema)
deploy/     Docker Compose stack and Dockerfiles
docs/       Architecture, PostgreSQL guide, ADRs
```

## Prerequisites

| Tool | Version |
|---|---|
| .NET SDK | 10.0.300+ (pinned in `backend/global.json`) |
| Node.js | 26 LTS (`frontend/.nvmrc`; CI and the storefront image use Node 26; Node 22 is no longer validated) |
| PostgreSQL | 18, with a database you can create roles in; **or** Docker for the official `postgres:18` image |
| `psql` | for the one-time bootstrap |
| Docker + Compose | optional, for the containerized stack |

## 1. Database setup (once)

Create the least-privilege roles and the schema as a PostgreSQL administrator (the passwords are psql variables, never part of the script):

```bash
createdb cicek
psql -v ON_ERROR_STOP=1 -d cicek <<'SQL'
\set migrator_password '<migrator password>'
\set app_password '<runtime password>'
\i db/bootstrap/postgresql/provision.sql
SQL
```

Store the passwords as user-secrets (development) or environment variables (`Database__Password`):

```bash
cd backend
dotnet user-secrets set Database:Password <cicek_migrator password> --id cicek-dbmigrator-dev
dotnet user-secrets set Database:Password <cicek_app password>      --id cicek-api-dev
dotnet user-secrets set Auth:Jwt:SigningKey "$(openssl rand -base64 48)" --id cicek-api-dev
```

`Host`, `Port` and `Database` default to `localhost`, `5432` and `cicek` (see `appsettings.json`); override them with `Database__Host` and so on. All keys are listed in [docs/postgresql-database.md §3](docs/postgresql-database.md#3-connection-configuration).

## 2. Migrations

```bash
cd backend
dotnet tool restore
dotnet run --project src/Cicek.DbMigrator -- migrate      # migrations + runtime grants + roles
dotnet run --project src/Cicek.DbMigrator -- status
CICEK_ADMIN_PASSWORD='<min 10 chars>' dotnet run --project src/Cicek.DbMigrator -- create-admin --email admin@example.com
```

Adding and reviewing migrations: [docs/postgresql-database.md §4](docs/postgresql-database.md#4-schema-and-migrations). Do not use `dotnet ef database update`.

## 3. Run

```bash
# API → http://localhost:5080  (Swagger UI at /swagger in Development)
cd backend && dotnet run --project src/Cicek.Api --launch-profile http

# Storefront → http://localhost:3000
cd frontend
npm ci
cp apps/storefront/.env.example apps/storefront/.env.local   # adjust if needed
npm run dev
```

Health: `GET /health/live` (process up) and `GET /health/ready` (PostgreSQL reachable).

### Marketplace configuration and workflow

Market settings live in the `Marketplace` section of `backend/src/Cicek.Api/appsettings.json` (currency, time zone, default commission, delivery fee, payment timeout, image host allowlist). See [docs/marketplace-core.md §4](docs/marketplace-core.md#4-configuration-marketplace-section). **Set `Marketplace__ImageHostAllowlist__0=<your CDN host>` in production.**

### Run the full MVP locally

```bash
# 0. Once: database accounts and secrets (sections 1-2 above), then migrate
cd backend && dotnet run --project src/Cicek.DbMigrator -- migrate

# 1. Development administrator (password from an environment variable, never an argument). Creates a new account only:
#    an address that already has a non-administrator account is refused (exit code 3) and nothing is changed.
CICEK_ADMIN_PASSWORD='<min 10 chars>' dotnet run --project src/Cicek.DbMigrator -- create-admin --email admin@example.com

# 2. Optional, DEVELOPMENT ONLY: sample florists, products and a customer (refused in Production)
CICEK_ALLOW_DEMO_SEED=true CICEK_DEMO_PASSWORD='<min 10 chars>' DOTNET_ENVIRONMENT=Development \
  dotnet run --project src/Cicek.DbMigrator -- seed-demo
#    creates demo.customer@example.test and demo.florist1..3@example.test (all with CICEK_DEMO_PASSWORD) and 3 approved demo shops

# 3. API (http://localhost:5080) and storefront (http://localhost:3000), in two terminals
cd backend  && dotnet run --project src/Cicek.Api --launch-profile http
cd frontend && npm ci && npm run dev
```

**Images.** Product and florist images are uploaded through the UI (JPEG/PNG/WebP, 5 MB). In Development the API stores them on disk (`Media:Provider=Local`, folder `backend/.local-media`, git-ignored). **Production needs an object-storage adapter behind `IImageStorage` (not yet written) and `Marketplace:ImageHostAllowlist` for external image URLs**; with no provider configured, uploads answer 503, and with an empty allowlist external image URLs are rejected. See `docs/adr/0014-image-storage.md`.

The UI defaults to Azerbaijani (`NEXT_PUBLIC_DEFAULT_LOCALE=az`); the header has a language switcher (az / tr / en). Market defaults are AZN and Asia/Baku (`Marketplace` settings).

**Accounts and panels**

| Role | How to get it | Panel |
|---|---|---|
| Customer | Register at `/register` | `/products`, `/cart`, `/account/orders` |
| Florist | Any registered user applies at `/seller` (or use a demo florist) | `/seller`: shop profile, products, orders |
| Administrator | Only `DbMigrator create-admin` (public registration never grants it) | `/admin`: overview, florists, orders, categories, users |

**Approval and order workflow (all in the UI)**
1. A florist applies at `/seller`; the shop is *awaiting approval* and not public.
2. An administrator opens `/admin/shops?status=PendingApproval`, reviews the shop and **approves** or **rejects** (a reason is required). A rejected florist sees the reason, corrects the details and applies again.
3. The approved florist adds products. Customers find them, add them to the cart and check out (a multi-florist cart becomes one order per florist).
4. Orders start as *awaiting payment*. **No payment provider is integrated**: an administrator records a manual payment at `/admin/orders/{orderNumber}` (clearly labelled; it takes no money and is audited). The florist then accepts, prepares, marks ready and delivered (reported manually, not courier tracking). Unpaid orders expire after `PaymentTimeout` and release stock.

### Docker Compose (PostgreSQL 18 + migrator + API + storefront)

The stack is exercised by the `compose-e2e` CI job (clean start, migrations, health checks, the full Playwright suite). The previous Oracle-based stack is preserved at the tag `oracle-final`.

```bash
cp deploy/.env.example deploy/.env            # git-ignored; set the three database passwords and JWT_SIGNING_KEY (>= 32 random chars)
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
docker compose -f deploy/docker-compose.yml --env-file deploy/.env ps   # wait until postgres, api and storefront are "healthy"; migrator exits 0
```

| Service | Port | Health |
|---|---|---|
| postgres | host 5433 → 5432 | TCP `pg_isready` **and** the runtime login exists (so the migrator cannot race the bootstrap) |
| migrator | none (one-shot) | `service_completed_successfully` gates the API |
| api | 5080 → 8080 | `/health/ready` (database reachable) |
| storefront | 3000 | HTTP 200 on `/login`; starts after the API is healthy |

- The first start downloads the PostgreSQL image. Data lives in the named volumes `cicek_postgres-data` and `cicek_media-data`; **never use `docker compose down -v`** unless you intend to erase them. `docker compose stop` / `restart` keep the data.
- `deploy/postgres/initdb/01_provision_cicek.sh` runs once, when the data directory is first created, and runs `db/bootstrap/postgresql/provision.sql` (roles `cicek_owner`, `cicek_migrator`, `cicek_app_role`, `cicek_app` and the schema). The role passwords reach `psql` on standard input only.
- Create an administrator: `docker compose -f deploy/docker-compose.yml --env-file deploy/.env run --rm -e CICEK_ADMIN_PASSWORD=<password> migrator create-admin --email you@example.com`.
- The stack runs the API with `ASPNETCORE_ENVIRONMENT=Development` (override with `ASPNETCORE_ENVIRONMENT` in `deploy/.env`). Production-like environments refuse to start with `Marketplace__AllowAnyExternalImageHost=true` or `Media__Provider=Local`, and without a valid `Auth__Jwt__SigningKey`.
- For automated end-to-end runs only, add `AUTH_RATE_LIMIT=1000` to `deploy/.env` (default 10 sign-in/registration requests per minute per IP) and prefer `bash deploy/scripts/e2e-stack.sh`, which starts an isolated stack with one storefront process per portal (customer `http://localhost:3100`, seller `http://seller.localhost:3101`, admin `http://admin.localhost:3102`, plus a second customer process on 3103) and sets every variable the suite needs (`E2E_EXTERNAL_STACK`, `E2E_CUSTOMER_URL`, `E2E_SELLER_URL`, `E2E_ADMIN_URL`, `E2E_CUSTOMER_B_URL`, `E2E_API_URL`, `E2E_FULL_STACK`, `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD`). The `*.localhost` names must resolve to the loopback address (most systems do this; otherwise add `127.0.0.1 seller.localhost admin.localhost` to the hosts file). Start the extra portals of the development stack with `docker compose --profile seller --profile admin ...`. The tests create users, florists and orders, so only do this against this disposable stack.
- **Which visitor a rate limit counts.** The API limits per client address and believes `X-Forwarded-For` only from the peers listed in `ReverseProxy:KnownProxies` (addresses) or `ReverseProxy:KnownNetworks` (CIDR subnets; trusting every address is refused). The storefront forwards a visitor address only when `TRUSTED_PROXY_HOPS` says how many reverse proxies in front of it append to that header. This Compose stack has no reverse proxy, so neither is set and all visitors share the storefront's quota. A deployment must set both, and must make the storefront reachable only through its proxy and the API only through the storefront.
- **Shutting down.** The PostgreSQL service has `stop_grace_period: 1m` so a stop performs a clean shutdown. Never use `down -v`: it deletes the data volumes.
- **Isolated end-to-end stack.** `deploy/scripts/e2e-stack.sh [project]` starts a separate Compose project (own volumes, ports 5533/5180/3100/3101, generated throwaway secrets), waits on the real health checks, creates an administrator and runs the whole Playwright suite; it is also what the CI job `compose-e2e` runs. It never deletes anything. `POSTGRES_IMAGE` can point it at another PostgreSQL image. No repository secrets are used.
- Port already in use? Stop the other process or change the left-hand port in `deploy/docker-compose.yml`; the API must stay reachable from the storefront container as `api:8080`.

## 4. Tests and checks

```bash
# Backend: format, build (warnings = errors), all tests
cd backend
dotnet format Cicek.slnx --verify-no-changes
dotnet build Cicek.slnx
dotnet test --solution Cicek.slnx
```

PostgreSQL integration tests need a database whose name ends in `_test` (the fixture recreates its `cicek` schema):

```bash
createdb cicek_test
psql -v ON_ERROR_STOP=1 -d cicek_test <<'SQL'
\set migrator_password '<pwd>'
\set app_password '<pwd>'
\i db/bootstrap/postgresql/provision.sql
SQL
dotnet user-secrets set TestDatabase:MigratorPassword <pwd> --id cicek-tests-dev
dotnet user-secrets set TestDatabase:AppPassword   <pwd> --id cicek-tests-dev
```
Without these settings, the PostgreSQL tests are reported as **skipped**.

```bash
# Frontend
cd frontend
npm run generate:api      # regenerate types after API changes (the API build writes backend/openapi/cicek-api.json)
npm run format:check && npm run lint && npm run typecheck && npm test && npm run build
npx --workspace @cicek/storefront playwright install chromium
npx --workspace @cicek/storefront playwright test --project=chrome   # real Chrome: Azerbaijani formatting (needs Google Chrome installed)
npm run test:e2e                                  # smoke tests (starts the built storefront; no API needed)
# Full journey through the UI for all three roles (API must be running; use an administrator from create-admin):
E2E_FULL_STACK=1 E2E_ADMIN_EMAIL=<admin email> E2E_ADMIN_PASSWORD=<admin password> npm run test:e2e
# Tests pin the UI language to English via a cookie; one test checks the Azerbaijani default.
```

CI: `.github/workflows/ci.yml` runs four jobs; Dependabot (`.github/dependabot.yml`) proposes weekly updates.

| Job | What it checks |
|---|---|
| `backend` | NuGet vulnerability scan, `dotnet format`, warnings-as-errors build, all tests against a PostgreSQL 18 service container, OpenAPI document up to date |
| `frontend` | production `npm audit`, generated API client up to date, format, lint, typecheck, unit tests, build, Playwright smoke tests |
| `docker-images` | builds the API, migrator and storefront images (not pushed) and validates the Compose file |
| `compose-e2e` | starts the whole stack with `deploy/scripts/e2e-stack.sh` and runs the full Playwright suite (all roles) |



## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| API log: `PostgreSQL database … is unreachable (NETWORK)` | Server not running, or wrong `Database__Host` / `Database__Port` |
| `SQLSTATE 28P01` | Wrong username or password in the configuration |
| `SQLSTATE 3D000` | The database named in `Database__Database` does not exist |
| `SQLSTATE 42501` or `42P01` from the API after a new migration | Grants not synchronized: run the DbMigrator, not `dotnet ef database update` |
| Migrator: effective role is not `cicek_owner` | Set `Database__Role=cicek_owner` and use the `cicek_migrator` login |
| Validation error on startup naming `Database:*` or `Auth:Jwt:SigningKey` | Missing secret; see section 1 |
| `dotnet test` says VSTest is not supported | Use the .NET 10 SDK; `global.json` selects Microsoft.Testing.Platform |
