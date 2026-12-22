#!/bin/bash
# Executed once by the official postgres image when it initializes an EMPTY data directory (/docker-entrypoint-initdb.d).
# Runs the same provisioning script a DBA would run (db/bootstrap/postgresql/provision.sql) against the application
# database named by POSTGRES_DB. The passwords reach psql on standard input only: nothing is written to disk or to the
# process list.
set -euo pipefail

if [[ -z "${CICEK_MIGRATOR_PASSWORD:-}" || -z "${CICEK_APP_PASSWORD:-}" ]]; then
  echo "CICEK_MIGRATOR_PASSWORD and CICEK_APP_PASSWORD must be set" >&2
  exit 1
fi

# Generated passwords contain letters, digits and underscores only; refuse anything else instead of quoting it.
for value in "$CICEK_MIGRATOR_PASSWORD" "$CICEK_APP_PASSWORD"; do
  if [[ ! "$value" =~ ^[A-Za-z0-9_]+$ ]]; then
    echo "Database passwords may contain letters, digits and underscores only." >&2
    exit 1
  fi
done

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${POSTGRES_DB:-$POSTGRES_USER}" <<SQL
\set migrator_password '${CICEK_MIGRATOR_PASSWORD}'
\set app_password '${CICEK_APP_PASSWORD}'
\i /opt/cicek/bootstrap/provision.sql
SQL
