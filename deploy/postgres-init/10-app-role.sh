#!/bin/sh
# Runs ONCE, when the PostgreSQL data directory is first initialised
# (docker-entrypoint-initdb.d). Creates the application role and its database:
#
#   OSP_DB_USER      role the API connects as — LOGIN only: not a superuser,
#                    cannot create databases or roles, cannot replicate
#   OSP_DB_NAME      database owned by that role
#   OSP_DB_PASSWORD  its password (never printed)
#
# The superuser (POSTGRES_USER / POSTGRES_PASSWORD) stays separate and is used
# for administration only. Changing OSP_DB_PASSWORD later does NOT re-run this
# script — see deploy/README.md, "Secret rotation".
set -eu

: "${OSP_DB_USER:?OSP_DB_USER is not set}"
: "${OSP_DB_NAME:?OSP_DB_NAME is not set}"
: "${OSP_DB_PASSWORD:?OSP_DB_PASSWORD is not set}"

# The password travels as a psql variable, quoted by psql itself (:'pw'), so it
# never appears in a process listing and needs no shell or SQL escaping here.
psql -v ON_ERROR_STOP=1 --no-psqlrc --quiet \
  --username "${POSTGRES_USER:-postgres}" --dbname postgres \
  -v app_user="$OSP_DB_USER" -v app_db="$OSP_DB_NAME" -v app_pw="$OSP_DB_PASSWORD" <<'SQL'
CREATE ROLE :"app_user" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'app_pw';
CREATE DATABASE :"app_db" OWNER :"app_user" ENCODING 'UTF8';
REVOKE ALL ON DATABASE :"app_db" FROM PUBLIC;
SQL

echo "postgres-init: role \"$OSP_DB_USER\" (non-superuser) and database \"$OSP_DB_NAME\" created"
