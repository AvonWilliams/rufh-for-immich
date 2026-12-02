#!/usr/bin/env bash
# Removes everything this fork added to an Immich database, so that standard Immich starts on it, without needing the
# fork's server image. Use it when you leave the fork and `immich-admin rufh-purge` cannot run, for example because
# the fork image no longer starts on the database. Run it on the Docker host, from the folder that holds Immich's
# docker-compose.yml and .env, with the Immich server stopped and the database running.
#
#   rufh/revert-to-immich.sh            shows what it would remove, and changes nothing
#   rufh/revert-to-immich.sh --yes      removes it
#
# It removes:
#   - every unfinished resumable upload, and its partial file in Immich's upload folder;
#   - the fork's `rufh` schema (the current layout);
#   - the fork's table and its four migration records in Immich's own schema (the layout of early pre-release builds).
# Completed photos, videos, albums and every other Immich table are not touched. Take a database backup first.
#
# Options:
#   --yes                     make the changes (without it, nothing is changed)
#   --keep-files              leave the partial files on disk (they are listed)
#   --env-file FILE           Immich's .env (default ./.env); gives DB_USERNAME, DB_DATABASE_NAME and UPLOAD_LOCATION
#   --db-container NAME       the database container (default immich_postgres)
#   --db-user NAME            overrides DB_USERNAME (default postgres)
#   --db-name NAME            overrides DB_DATABASE_NAME (default immich)
#   --upload-location DIR     overrides UPLOAD_LOCATION: the host folder mounted as the server's media folder
#   --media-location PATH     the media folder inside the server container (default: /data or /usr/src/app/upload,
#                             recognised from the recorded paths)

set -euo pipefail

YES=0
KEEP_FILES=0
ENV_FILE=./.env
DB_CONTAINER=immich_postgres
DB_USER=
DB_NAME=
UPLOAD_LOCATION_ARG=
MEDIA_LOCATION=

die() { echo "STOP: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1 ;;
    --keep-files) KEEP_FILES=1 ;;
    --env-file) ENV_FILE=${2:?}; shift ;;
    --db-container) DB_CONTAINER=${2:?}; shift ;;
    --db-user) DB_USER=${2:?}; shift ;;
    --db-name) DB_NAME=${2:?}; shift ;;
    --upload-location) UPLOAD_LOCATION_ARG=${2:?}; shift ;;
    --media-location) MEDIA_LOCATION=${2:?}; shift ;;
    -h|--help) sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
  shift
done

# Reads one plain KEY=value line from the .env file, without running the file.
env_value() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -1 | sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

DB_USER=${DB_USER:-$(env_value DB_USERNAME)}
DB_USER=${DB_USER:-postgres}
DB_NAME=${DB_NAME:-$(env_value DB_DATABASE_NAME)}
DB_NAME=${DB_NAME:-immich}
UPLOAD_LOCATION=${UPLOAD_LOCATION_ARG:-$(env_value UPLOAD_LOCATION)}
if [ -n "$UPLOAD_LOCATION" ] && [ "${UPLOAD_LOCATION#/}" = "$UPLOAD_LOCATION" ] && [ -z "$UPLOAD_LOCATION_ARG" ]; then
  # A relative UPLOAD_LOCATION in .env is relative to the folder of the .env file
  UPLOAD_LOCATION="$(cd "$(dirname "$ENV_FILE")" && pwd)/$UPLOAD_LOCATION"
fi

sql() {
  docker exec -i "$DB_CONTAINER" psql -X -q -U "$DB_USER" -d "$DB_NAME" -At -v ON_ERROR_STOP=1 -c "$1"
}

docker inspect "$DB_CONTAINER" >/dev/null 2>&1 || die "no container named $DB_CONTAINER (use --db-container)"
sql 'SELECT 1' >/dev/null || die "cannot reach database $DB_NAME as $DB_USER in $DB_CONTAINER"
[ "$(sql "SELECT to_regclass('public.kysely_migrations') IS NOT NULL")" = t ] \
  || die "$DB_NAME in $DB_CONTAINER is not an Immich database"

# Nothing else may be connected: a running server could be writing an upload while it is removed.
others=$(sql "SELECT count(*) FROM pg_stat_activity
  WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'")
if [ "$others" != 0 ]; then
  die "$others other connection(s) to $DB_NAME. Stop the Immich server first (docker compose stop immich-server)."
fi

LEGACY="'1792998482788-AddAssetUploadTable','1793045122648-AddAssetUploadVisibility','1794048433474-AddAssetUploadSharedLink','1794700000000-AddAssetUploadMetadata'"
IFS=' ' read -r legacy_records legacy_table fork_schema fork_table < <(sql "SELECT
  (SELECT count(*) FROM public.kysely_migrations WHERE name IN ($LEGACY)) || ' ' ||
  (to_regclass('public.asset_upload') IS NOT NULL) || ' ' ||
  (to_regnamespace('rufh') IS NOT NULL) || ' ' ||
  (to_regclass('rufh.asset_upload') IS NOT NULL)")

# A public.asset_upload table is the fork's only when the fork's migration records are there too.
legacy=0
[ "$legacy_records" -gt 0 ] && legacy=1

if [ "$legacy" = 0 ] && [ "$fork_schema" = false ]; then
  echo "Nothing of the fork is left in $DB_NAME. Standard Immich can start on it."
  exit 0
fi

uploads=()
if [ "$fork_table" = true ]; then
  mapfile -t rows < <(sql "SELECT id || ' ' || path FROM rufh.asset_upload ORDER BY \"createdAt\"")
  uploads+=("${rows[@]}")
fi
if [ "$legacy" = 1 ] && [ "$legacy_table" = true ]; then
  mapfile -t rows < <(sql "SELECT id || ' ' || path FROM public.asset_upload ORDER BY \"createdAt\"")
  uploads+=("${rows[@]}")
fi

# Maps a path recorded inside the server container to the host, and only when it is an upload file named after its id
# inside the upload folder. Prints nothing for any other path.
host_path() {
  local id=$1 path=$2 media rel
  for media in ${MEDIA_LOCATION:-/data /usr/src/app/upload}; do
    media=${media%/}
    case "$path" in "$media"/upload/*) rel=${path#"$media"/} ;; *) continue ;; esac
    case "/$rel/" in */../*|*/./*) return 0 ;; esac
    case "$(basename "$rel")" in "$id"*) ;; *) return 0 ;; esac
    printf '%s/%s\n' "${UPLOAD_LOCATION%/}" "$rel"
    return 0
  done
}

echo "Database: $DB_NAME in $DB_CONTAINER"
[ "$fork_schema" = true ] && echo "- the fork's schema \"rufh\" (current layout): will be dropped"
if [ "$legacy" = 1 ]; then
  echo "- old layout: $legacy_records fork migration record(s) in Immich's list will be removed"
  [ "$legacy_table" = true ] && echo "- old layout: the table public.asset_upload will be dropped"
fi
echo "- unfinished uploads: ${#uploads[@]}"

files=()
outside=()
for row in "${uploads[@]}"; do
  [ -n "$row" ] || continue
  id=${row%% *}
  path=${row#* }
  if [ -z "$UPLOAD_LOCATION" ]; then
    echo "    $path"
    continue
  fi
  host=$(host_path "$id" "$path")
  if [ -z "$host" ]; then
    outside+=("$path")
  elif [ -e "$host" ]; then
    files+=("$host")
    echo "    $host (partial file, will be deleted)"
  else
    echo "    $host (no file on disk)"
  fi
done
for path in "${outside[@]}"; do echo "    $path (not in the upload folder: left alone)"; done

if [ "${#uploads[@]}" -gt 0 ] && [ -z "$UPLOAD_LOCATION" ] && [ "$KEEP_FILES" = 0 ]; then
  die "no UPLOAD_LOCATION: give --upload-location (or --env-file), or --keep-files to leave the partial files on disk"
fi

if [ "$YES" = 0 ]; then
  echo
  echo "Dry run: nothing was changed. Take a database backup, then run again with --yes."
  exit 0
fi

if [ "$KEEP_FILES" = 0 ]; then
  for file in "${files[@]}"; do
    rm -f -- "$file"
  done
fi

legacy_sql=
if [ "$legacy" = 1 ]; then
  legacy_sql="DROP TABLE IF EXISTS public.asset_upload;
    DELETE FROM public.kysely_migrations WHERE name IN ($LEGACY);
    DO \$\$ BEGIN
      IF to_regclass('public.migration_overrides') IS NOT NULL THEN
        DELETE FROM public.migration_overrides WHERE name = 'trigger_asset_upload_updatedAt';
      END IF;
    END \$\$;"
fi
sql "BEGIN; DROP SCHEMA IF EXISTS rufh CASCADE; $legacy_sql COMMIT;" >/dev/null

left=$(sql "SELECT (SELECT count(*) FROM public.kysely_migrations WHERE name IN ($LEGACY)) +
  (to_regnamespace('rufh') IS NOT NULL)::int")
[ "$left" = 0 ] || die "something of the fork is still in the database"
removed=${#files[@]}
[ "$KEEP_FILES" = 1 ] && removed=0
echo
echo "Removed ${#uploads[@]} unfinished upload(s), $removed partial file(s) and the fork's database objects."
echo "Now change the server image to the standard Immich image of the fork's base release or newer, and start it."
