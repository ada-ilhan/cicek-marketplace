#!/usr/bin/env bash
# Starts an ISOLATED Compose project (own containers, volumes and ports), creates an administrator and runs the Playwright
# suite against it. Used by CI (job "compose-e2e") and for local reliability runs, so both exercise the same procedure.
#
#   deploy/scripts/e2e-stack.sh [project-name]        default project: cicek-e2e (ports db 5533, api 5180, customer 3100, seller 3101, admin 3102, second customer process 3103)
#
# Environment (all optional):
#   E2E_ENV_FILE       path of the generated settings file. If it exists it is reused, so repeated runs against the same
#                      volumes keep matching database passwords. Created with mode 600; never print or commit it.
#   E2E_SKIP_UP=1      skip `compose up` (stack already running; used for restart/cold-start experiments)
#   E2E_PLAYWRIGHT_ARGS  extra arguments for `playwright test`
#   POSTGRES_IMAGE     test another PostgreSQL image (see deploy/.env.example)
#
# It never runs `down -v` and never touches another Compose project. Remove an isolated project yourself when finished.
set -euo pipefail

PROJECT="${1:-cicek-e2e}"
# This script creates test accounts with a known-to-the-script password: it refuses any project that is not an isolated end-to-end one.
case "$PROJECT" in
  ci|cicek-e2e|cicek-e2e-*|e2e|e2e-*) ;;
  *) echo "Refusing project name '$PROJECT': end-to-end projects are named ci, e2e, e2e-*, cicek-e2e or cicek-e2e-*." >&2; exit 2 ;;
esac
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$ROOT/deploy/docker-compose.yml"
DB_PORT="${POSTGRES_HOST_PORT:-5533}"
API_PORT="${API_HOST_PORT:-5180}"
# One storefront process per portal (same image). The portals are told apart by ORIGIN: cookies are host-only, so the seller
# and admin hosts (seller.localhost / admin.localhost) never see the customer cookies. CI maps the names in /etc/hosts.
CUSTOMER_PORT="${CUSTOMER_HOST_PORT:-3100}"
SELLER_PORT="${SELLER_HOST_PORT:-3101}"
ADMIN_PORT="${ADMIN_HOST_PORT:-3102}"
CUSTOMER_B_PORT="${CUSTOMER_B_HOST_PORT:-3103}"
CUSTOMER_ORIGIN="http://localhost:$CUSTOMER_PORT"
SELLER_ORIGIN="http://seller.localhost:$SELLER_PORT"
ADMIN_ORIGIN="http://admin.localhost:$ADMIN_PORT"
ENV_FILE="${E2E_ENV_FILE:-}"

if [[ -z "$ENV_FILE" ]]; then
  ENV_FILE="$(mktemp)"
  trap 'rm -f "$ENV_FILE"' EXIT
fi

rand() { openssl rand -hex "$(( ($1 + 1) / 2 ))" | cut -c1-"$1"; }  # hex: letters+digits only, no SIGPIPE under pipefail
mask() { if [[ -n "${GITHUB_ACTIONS:-}" ]]; then echo "::add-mask::$1"; fi; }

if [[ ! -s "$ENV_FILE" ]]; then
  umask 077
  admin_pw="Ca$(rand 22)_9"; migrator_pw="Cb$(rand 22)_9"; app_pw="Cc$(rand 22)_9"
  jwt="$(rand 48)"; e2e_admin_pw="Adm-$(rand 20)"
  for v in "$admin_pw" "$migrator_pw" "$app_pw" "$jwt" "$e2e_admin_pw"; do mask "$v"; done
  cat > "$ENV_FILE" <<EOF
POSTGRES_ADMIN_PASSWORD=$admin_pw
CICEK_MIGRATOR_PASSWORD=$migrator_pw
CICEK_APP_PASSWORD=$app_pw
JWT_SIGNING_KEY=$jwt
E2E_ADMIN_PASSWORD=$e2e_admin_pw
AUTH_RATE_LIMIT=1000
POSTGRES_HOST_PORT=$DB_PORT
API_HOST_PORT=$API_PORT
CUSTOMER_HOST_PORT=$CUSTOMER_PORT
SELLER_HOST_PORT=$SELLER_PORT
ADMIN_HOST_PORT=$ADMIN_PORT
CUSTOMER_B_HOST_PORT=$CUSTOMER_B_PORT
CUSTOMER_PORTAL_ORIGIN=$CUSTOMER_ORIGIN
SELLER_PORTAL_ORIGIN=$SELLER_ORIGIN
ADMIN_PORTAL_ORIGIN=$ADMIN_ORIGIN
EOF
  [[ -n "${POSTGRES_IMAGE:-}" ]] && echo "POSTGRES_IMAGE=$POSTGRES_IMAGE" >> "$ENV_FILE"
else
  while IFS='=' read -r key value; do
    [[ "$key" =~ PASSWORD|KEY ]] && mask "$value"
  done < "$ENV_FILE"
fi

# The e2e file only adds a second customer process (see its header). The profiles enable the seller and admin portals.
compose() {
  docker compose -p "$PROJECT" --profile seller --profile admin \
    -f "$COMPOSE_FILE" -f "$ROOT/deploy/docker-compose.e2e.yml" --env-file "$ENV_FILE" "$@"
}
setting() { grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2-; }

dump_logs() {
  echo "--- compose status"; compose ps -a || true
  echo "--- last log lines per service (secrets are never logged by the services)"
  compose logs --no-color --tail 60 || true
}

# The portal hosts must resolve on the machine that runs the tests (CI adds them to /etc/hosts; most desktop systems resolve
# *.localhost to loopback by themselves). Fail early and clearly instead of with a confusing connection error later.
for host in seller.localhost admin.localhost; do
  if ! getent hosts "$host" > /dev/null; then
    echo "error: $host does not resolve. Add \"127.0.0.1 seller.localhost admin.localhost\" to /etc/hosts." >&2
    exit 1
  fi
done

if [[ -z "${E2E_SKIP_UP:-}" ]]; then
  echo "Starting isolated stack '$PROJECT' (ports: db $DB_PORT, api $API_PORT, customer $CUSTOMER_PORT, seller $SELLER_PORT, admin $ADMIN_PORT)"
  # Build once: the storefront image is built by the customer service only and reused by the other portal processes, so the
  # build is neither repeated nor racing. Then start without building; --wait gates on the real health checks (database
  # provisioned, API /health/ready, and the HTTP check of EVERY portal process).
  compose build || { dump_logs; exit 1; }
  compose up -d --no-build --wait --wait-timeout 1200 || { dump_logs; exit 1; }
fi

# Create the administrator the end-to-end tests sign in with (idempotent).
# Exit code 3 = the account already exists (a re-run on kept volumes): it is already an Administrator, so that is fine.
admin_exit=0
compose run --rm -e CICEK_ADMIN_PASSWORD="$(setting E2E_ADMIN_PASSWORD)" migrator create-admin --email e2e-admin@example.com \
  > /dev/null || admin_exit=$?
if [ "$admin_exit" -ne 0 ] && [ "$admin_exit" -ne 3 ]; then dump_logs; exit 1; fi

# A read-only back-office account for the Support scenarios. TEST STACK ONLY (an isolated, throw-away database): it is created
# with the same DbMigrator command, then its role is switched from Administrator to Support, the role the product defines for
# customer support. No production provisioning path exists or is changed by this; the password is the stack's random one.
SUPPORT_SQL="DELETE FROM cicek.idn_user_roles WHERE user_id = (SELECT id FROM cicek.idn_users WHERE normalized_email = 'E2E-SUPPORT@EXAMPLE.COM') AND role_id = (SELECT id FROM cicek.idn_roles WHERE name = 'Administrator');
INSERT INTO cicek.idn_user_roles (user_id, role_id) SELECT u.id, r.id FROM cicek.idn_users u CROSS JOIN cicek.idn_roles r WHERE u.normalized_email = 'E2E-SUPPORT@EXAMPLE.COM' AND r.name = 'Support' ON CONFLICT DO NOTHING;"
# Exit code 3 = the account already exists (a re-run on kept volumes, where it is already Support): the role statement below is idempotent.
support_exit=0
compose run --rm -e CICEK_ADMIN_PASSWORD="$(setting E2E_ADMIN_PASSWORD)" migrator create-admin --email e2e-support@example.com \
  > /dev/null || support_exit=$?
if [ "$support_exit" -ne 0 ] && [ "$support_exit" -ne 3 ]; then dump_logs; exit 1; fi
compose exec -T -e PGPASSWORD="$(setting POSTGRES_ADMIN_PASSWORD)" postgres \
  psql -U postgres -d cicek -v ON_ERROR_STOP=1 -q -c "$SUPPORT_SQL" > /dev/null || { dump_logs; exit 1; }

cd "$ROOT/frontend/apps/storefront"
# The stack is external to Playwright (no webServer is started); every portal has its own URL.
export E2E_EXTERNAL_STACK=1
export E2E_CUSTOMER_URL="$CUSTOMER_ORIGIN"
export E2E_SELLER_URL="$SELLER_ORIGIN"
export E2E_ADMIN_URL="$ADMIN_ORIGIN"
export E2E_CUSTOMER_B_URL="http://localhost:$CUSTOMER_B_PORT"
export E2E_API_URL="http://localhost:$API_PORT"
export E2E_FULL_STACK=1
export E2E_ADMIN_EMAIL=e2e-admin@example.com
export E2E_SUPPORT_EMAIL=e2e-support@example.com
E2E_ADMIN_PASSWORD="$(setting E2E_ADMIN_PASSWORD)"
export E2E_ADMIN_PASSWORD
export E2E_SUPPORT_PASSWORD="$E2E_ADMIN_PASSWORD"

# shellcheck disable=SC2086
if ! npx playwright test ${E2E_PLAYWRIGHT_ARGS:-}; then
  dump_logs
  exit 1
fi
