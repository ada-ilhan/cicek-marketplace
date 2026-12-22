-- Provisions the PostgreSQL roles, the application schema and the database-level privileges (docs/postgresql-database.md).
--
-- Run ONCE per database by a PostgreSQL administrator (a superuser, or a role with CREATEROLE that owns the database),
-- connected to the target application database. Safe to run again: roles and the schema are kept, passwords and
-- privileges are re-applied. The application itself never runs this script.
--
--   psql -v ON_ERROR_STOP=1 -d <database> -f provision.sql      (after \set migrator_password / \set app_password, see below)
--
-- The two passwords are psql variables, so they are never part of the script text and never reach a shell history:
--     \set migrator_password '...'
--     \set app_password '...'
--     \i provision.sql
-- (CI and the Compose stack feed the \set lines on standard input.)
--
-- Role model
--   cicek_owner     NOLOGIN  owns the schema and every object in it. Nobody logs in as the owner.
--   cicek_migrator  LOGIN    member of cicek_owner; the DbMigrator logs in as it and assumes cicek_owner (Database:Role).
--   cicek_app_role  NOLOGIN  carries the runtime privileges; the synchronizer grants them (SchemaPrivilegeSynchronizer).
--   cicek_app       LOGIN    member of cicek_app_role; what the API runs as. Cannot create, alter or drop anything.
-- None of them is a superuser, can create databases or roles, replicate or bypass row-level security.

\set ON_ERROR_STOP on

-- Roles ---------------------------------------------------------------------------------------------------------------
SELECT 'CREATE ROLE cicek_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cicek_owner') \gexec

SELECT 'CREATE ROLE cicek_app_role NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cicek_app_role') \gexec

SELECT 'CREATE ROLE cicek_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS IN ROLE cicek_owner'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cicek_migrator') \gexec

SELECT 'CREATE ROLE cicek_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS IN ROLE cicek_app_role'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cicek_app') \gexec

-- Re-assert attributes and memberships on every run (a role that pre-existed with wider rights is repaired, not trusted).
ALTER ROLE cicek_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE cicek_app_role NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE cicek_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE cicek_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT cicek_owner TO cicek_migrator;
GRANT cicek_app_role TO cicek_app;

-- The migrator holds no owner rights until it explicitly assumes the owner role (Database:Role): NOINHERIT.
ALTER ROLE cicek_migrator NOINHERIT;

-- Passwords are stored as SCRAM-SHA-256 verifiers (password_encryption default since PostgreSQL 14).
ALTER ROLE cicek_migrator PASSWORD :'migrator_password';
ALTER ROLE cicek_app PASSWORD :'app_password';

-- The runtime login resolves unqualified names in the application schema only, never in "public".
ALTER ROLE cicek_app SET search_path = cicek;
ALTER ROLE cicek_migrator SET search_path = cicek;

-- Database level --------------------------------------------------------------------------------------------------------
-- Nobody gets in by default (PUBLIC would otherwise hold CONNECT and TEMPORARY); only the two logins do.
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO cicek_migrator, cicek_app', current_database()) \gexec
-- The owner role creates the application schema (also needed by EF Core's schema check during a migration).
SELECT format('GRANT CREATE ON DATABASE %I TO cicek_owner', current_database()) \gexec

-- "public" is not an application location: nothing may create objects there.
REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- Application schema ------------------------------------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS cicek AUTHORIZATION cicek_owner;
ALTER SCHEMA cicek OWNER TO cicek_owner;
REVOKE ALL ON SCHEMA cicek FROM PUBLIC;
-- cicek_app_role receives USAGE (and the table privileges) from the DbMigrator after each migration run, so that the
-- granted set always equals the policy in SchemaPrivilegeSynchronizer, including for tables added by later migrations.
