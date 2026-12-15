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
#   - every unfinished resumable upload, and its partial file: in the fork's `rufh-partial` folder of the media
#     folder, or in Immich's upload folder for an upload that an older fork build started;
#   - the storage quota those uploads reserved;
#   - the folders of `rufh-partial` left empty. A file there that is not an unfinished upload's is never deleted: after
#     a rollback to rufh-v30 or older mid-upload, a photo that the older server completed keeps its original there
#     (this fork moves it into the upload folder when it starts again); such files are listed;
#   - the fork's `rufh` schema (the current layout); refused while it holds anything but the fork's tables;
#   - the fork's table and its four migration records in Immich's own schema (the layout of early pre-release builds);
#   - the fork's settings in Immich's system config (`backup.upload`, `nightlyTasks.removeStaleUploads`,
#     `newVersionCheck.rufhEnabled`), which standard Immich would otherwise report as unknown keys at every start, and
#     the record of the fork's release check;
# Completed photos, videos, albums and every other Immich table are not touched. Take a database backup first.
#
# Options:
#   --yes                     make the changes (without it, nothing is changed)
#   --keep-files              leave the partial files and the `rufh-partial` folders on disk (the files are listed)
#   --env-file FILE           Immich's .env (default ./.env); gives DB_USERNAME, DB_DATABASE_NAME and UPLOAD_LOCATION
#   --db-container NAME       the database container (default immich_postgres)
#   --db-user NAME            overrides DB_USERNAME (default postgres)
#   --db-name NAME            overrides DB_DATABASE_NAME (default immich)
#   --upload-location DIR     overrides UPLOAD_LOCATION: the host folder, or the Docker volume, mounted as the server's
#                             media folder
#   --media-location PATH     the media folder inside the server container (default: /data or /usr/src/app/upload,
#                             recognised from the recorded paths)
#
# Exit status: 0 done (or nothing to do, or a dry run); 1 stopped, the database unchanged; 2 the database was changed
# but the result could not be checked (the message says what to look at); 3 the database was reverted but some
# partial files could not be deleted (they are listed).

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
    -h|--help) sed -n '2,/^[^#]/{/^#/p}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
  shift
done

# Reads one plain KEY=value line from the .env file, without running the file. An unquoted value ends at " #", as in
# Docker Compose.
env_value() {
  [ -f "$ENV_FILE" ] || return 0
  local value
  value=$(sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -1)
  case "$value" in
    \"*) value=${value#\"}; value=${value%%\"*} ;;
    \'*) value=${value#\'}; value=${value%%\'*} ;;
    *) value=$(printf '%s' "$value" | sed -e 's/[[:space:]]#.*$//' -e 's/[[:space:]]*$//') ;;
  esac
  printf '%s' "$value"
}

DB_USER=${DB_USER:-$(env_value DB_USERNAME)}
DB_USER=${DB_USER:-postgres}
DB_NAME=${DB_NAME:-$(env_value DB_DATABASE_NAME)}
DB_NAME=${DB_NAME:-immich}
UPLOAD_LOCATION=${UPLOAD_LOCATION_ARG:-$(env_value UPLOAD_LOCATION)}
if [ -n "$UPLOAD_LOCATION" ] && [ "${UPLOAD_LOCATION#/}" = "$UPLOAD_LOCATION" ]; then
  if [ -z "$UPLOAD_LOCATION_ARG" ]; then
    # A relative UPLOAD_LOCATION in .env is relative to the folder of the .env file
    UPLOAD_LOCATION="$(cd "$(dirname "$ENV_FILE")" && pwd)/$UPLOAD_LOCATION"
  elif [ -d "$UPLOAD_LOCATION" ] || [[ "$UPLOAD_LOCATION" == */* ]]; then
    UPLOAD_LOCATION="$(pwd)/$UPLOAD_LOCATION"
  fi
  # Anything else is the name of a Docker volume.
fi

psql_() { docker exec -i "$DB_CONTAINER" psql -X -q -U "$DB_USER" -d "$DB_NAME" -At -v ON_ERROR_STOP=1 "$@"; }
sql() { psql_ -c "$1"; }

docker inspect "$DB_CONTAINER" >/dev/null 2>&1 || die "no container named $DB_CONTAINER (use --db-container)"
sql 'SELECT 1' >/dev/null || die "cannot reach database $DB_NAME as $DB_USER in $DB_CONTAINER"
[ "$(sql "SELECT to_regclass('public.kysely_migrations') IS NOT NULL")" = t ] \
  || die "$DB_NAME in $DB_CONTAINER is not an Immich database"

# Whether Immich's stored system config still holds a setting only the fork knows, or the fork's release-check record.
FORK_SETTINGS="(EXISTS (SELECT 1 FROM public.system_metadata WHERE key = 'system-config'
  AND (value #> '{backup,upload}' IS NOT NULL OR value #> '{nightlyTasks,removeStaleUploads}' IS NOT NULL
    OR value #> '{newVersionCheck,rufhEnabled}' IS NOT NULL))
  OR EXISTS (SELECT 1 FROM public.system_metadata WHERE key = 'rufh-release-check-state'))"
LEGACY="'1792998482788-AddAssetUploadTable','1793045122648-AddAssetUploadVisibility','1794048433474-AddAssetUploadSharedLink','1794700000000-AddAssetUploadMetadata'"
state=$(sql "SELECT
  (SELECT count(*) FROM public.kysely_migrations WHERE name IN ($LEGACY)) || ' ' ||
  (to_regclass('public.asset_upload') IS NOT NULL) || ' ' ||
  (to_regnamespace('rufh') IS NOT NULL) || ' ' ||
  (to_regclass('rufh.asset_upload') IS NOT NULL) || ' ' ||
  ($FORK_SETTINGS)")
read -r legacy_records legacy_table fork_schema fork_table fork_settings <<< "$state"

# A public.asset_upload table is the fork's only when the fork's migration records are there too.
legacy=0
[ "$legacy_records" -gt 0 ] && legacy=1

if [ "$legacy" = 0 ] && [ "$fork_schema" = false ] && [ "$fork_settings" = false ]; then
  echo "Nothing of the fork is left in $DB_NAME. Standard Immich can start on it."
  if [ "$legacy_table" = true ]; then
    echo "A table public.asset_upload exists without the fork's migration records, so it is not treated as the fork's"
    echo "and is left alone."
  fi
  exit 0
fi

# Immich creates its own tables in the fork's schema when the database user is named rufh ("$user" comes first in its
# search path), and dropping the schema would drop them. Every object created in a schema depends on it, whatever its
# kind, so this finds anything there but the fork's tables.
if [ "$fork_schema" = true ]; then
  other=$(sql "SELECT o.type || ' ' || o.identity FROM pg_depend d, pg_identify_object(d.classid, d.objid, d.objsubid) o
    WHERE d.refclassid = 'pg_namespace'::regclass AND d.refobjid = 'rufh'::regnamespace AND d.deptype = 'n'
      AND NOT (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT oid FROM pg_class WHERE relnamespace =
        'rufh'::regnamespace AND relname IN ('asset_upload', 'rufh_migrations', 'rufh_migrations_lock')))
    ORDER BY 1") || die "could not read what the schema rufh holds; nothing was changed"
  [ -z "$other" ] || die "the schema rufh holds more than the fork's tables, so nothing was changed:
$(sed 's/^/    /' <<< "$other")
Immich creates its tables there when the database user is named rufh. Move each to the public schema (for a table:
ALTER TABLE rufh.<name> SET SCHEMA public), then run this again."
fi

# Stop the server first. Safety does not depend on this check (an idle server may hold no connection): the removal
# below locks the tables and commits before any file is deleted.
others=$(sql "SELECT count(*) FROM pg_stat_activity
  WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'")
if [ "$others" != 0 ]; then
  die "$others other connection(s) to $DB_NAME. Stop the Immich server first (docker compose stop immich-server)."
fi

# A path that a finished photo or video already owns, as its original or as another of its files (such as a sidecar), is
# never listed, whatever the upload table says.
UNOWNED='NOT EXISTS (SELECT 1 FROM public.asset a WHERE a."originalPath" = u.path)
  AND NOT EXISTS (SELECT 1 FROM public.asset_file f WHERE f.path = u.path)'

# The unfinished uploads, one "<id> <path>" per line, from whichever layout is present.
upload_query() {
  local parts=()
  [ "$fork_table" = true ] && parts+=("SELECT u.id || ' ' || u.path FROM rufh.asset_upload u WHERE $UNOWNED")
  [ "$legacy" = 1 ] && [ "$legacy_table" = true ] \
    && parts+=("SELECT u.id || ' ' || u.path FROM public.asset_upload u WHERE $UNOWNED")
  if [ "${#parts[@]}" = 0 ]; then echo "SELECT NULL WHERE false"; return; fi
  local IFS=$'\n'
  # UNION, not UNION ALL: an upload present in both layouts is listed once.
  printf '%s' "${parts[0]}"; [ "${#parts[@]}" = 2 ] && printf ' UNION %s' "${parts[1]}"
  echo
}

# The partial files are checked and deleted from a throwaway container with the media folder mounted (the database's
# own image, already on this machine), so root-owned folders and Docker volumes work like plain folders.
# The first argument is the mount option: ":ro" to look, "" to delete.
in_media() {
  local mode=$1 script=$2; shift 2
  local caps=()
  [ "$mode" = :ro ] || caps+=(--cap-add DAC_OVERRIDE)
  docker run --rm --network none --read-only --cap-drop ALL "${caps[@]}" --security-opt no-new-privileges -v "$UPLOAD_LOCATION:/media$mode" --entrypoint sh \
    "$(docker inspect -f '{{.Config.Image}}' "$DB_CONTAINER")" -c "$script" _ "$@"
}

# Docker creates a missing folder or volume on mount, which would read as "no file on disk": refuse instead.
check_upload_location() {
  if [ "${UPLOAD_LOCATION#/}" != "$UPLOAD_LOCATION" ]; then
    [ -d "$UPLOAD_LOCATION" ] || die "the upload location $UPLOAD_LOCATION is not a folder on this machine"
  else
    docker volume inspect "$UPLOAD_LOCATION" >/dev/null 2>&1 \
      || die "no Docker volume named $UPLOAD_LOCATION (see docker volume ls; Compose prefixes the project name)"
  fi
}

# The path of an upload file inside the media folder, and only when it is a file named after its id inside the fork's
# partials folder or the upload folder. Prints nothing for any other path.
media_path() {
  local id=$1 path=$2 media rel medias=(/data /usr/src/app/upload)
  [ -n "$MEDIA_LOCATION" ] && medias=("$MEDIA_LOCATION")
  for media in "${medias[@]}"; do
    media=${media%/}
    case "$path" in "$media"/rufh-partial/* | "$media"/upload/*) rel=${path#"$media"/} ;; *) continue ;; esac
    case "/$rel/" in */../*|*/./*) return 0 ;; esac
    case "$(basename "$rel")" in "$id"*) ;; *) return 0 ;; esac
    printf '%s\n' "$rel"
    return 0
  done
}

# Prints the plan for the given "<id> <path>" lines and fills `files` with the partial files (inside the media folder)
# that exist on disk.
files=()
PROBE_FAILED=0
plan() {
  local row id path rel count=0 outside=() rels=() state action probe
  while IFS= read -r row; do
    [ -n "$row" ] || continue
    count=$((count + 1))
    id=${row%% *}
    path=${row#* }
    if [ -z "$UPLOAD_LOCATION" ]; then echo "    $path"; continue; fi
    rel=$(media_path "$id" "$path")
    if [ -z "$rel" ]; then outside+=("$path"); else rels+=("$rel"); fi
  done <<< "$1"
  UPLOADS=$count
  action="will be deleted"
  [ "$KEEP_FILES" = 1 ] && action="kept (--keep-files)"
  if [ "${#rels[@]}" -gt 0 ]; then
    if probe=$(in_media :ro 'for f; do if [ -e "/media/$f" ]; then echo "present $f"; else echo "absent $f"; fi; done' \
      "${rels[@]}"); then
      while read -r state rel; do
        if [ "$state" = present ]; then
          files+=("$rel")
          echo "    $UPLOAD_LOCATION/$rel (partial file, $action)"
        else
          echo "    $UPLOAD_LOCATION/$rel (no file on disk)"
        fi
      done <<< "$probe"
    else
      # Could not look: treat every file as present, so nothing is silently skipped.
      PROBE_FAILED=1
      files+=("${rels[@]}")
      for rel in "${rels[@]}"; do echo "    $UPLOAD_LOCATION/$rel (could not be checked)"; done
    fi
  fi
  for path in "${outside[@]}"; do echo "    $path (not in the partials or upload folder: left alone)"; done
}

[ -z "$UPLOAD_LOCATION" ] || check_upload_location
rows=$(sql "$(upload_query)") || die "could not read the unfinished uploads; nothing was changed"
echo "Database: $DB_NAME in $DB_CONTAINER"
[ "$fork_schema" = true ] && echo "- the fork's schema \"rufh\" (current layout): will be dropped"
if [ "$legacy" = 1 ]; then
  echo "- old layout: $legacy_records fork migration record(s) in Immich's list will be removed"
  [ "$legacy_table" = true ] && echo "- old layout: the table public.asset_upload will be dropped"
fi
[ "$fork_settings" = true ] \
  && echo "- the fork's settings in Immich's system config (backup.upload, nightlyTasks.removeStaleUploads, newVersionCheck.rufhEnabled) and its release-check record: will be removed"
echo "- unfinished uploads:"
plan "$rows"
echo "  $UPLOADS in all"
if [ -n "$UPLOAD_LOCATION" ] && [ "$KEEP_FILES" = 0 ]; then
  echo "- the empty folders of $UPLOAD_LOCATION/rufh-partial (the fork's unfinished files): will be deleted"
fi

[ "$PROBE_FAILED" = 0 ] || die "could not look into the upload location $UPLOAD_LOCATION; nothing was changed"
if [ "$UPLOADS" -gt 0 ] && [ -z "$UPLOAD_LOCATION" ] && [ "$KEEP_FILES" = 0 ]; then
  die "no UPLOAD_LOCATION: give --upload-location (or --env-file), or --keep-files to leave the partial files on disk"
fi

if [ "$YES" = 0 ]; then
  echo
  echo "Dry run: nothing was changed. Take a database backup, then run again with --yes."
  exit 0
fi

# One transaction: lock every table the drop touches without waiting (as immich-admin rufh-purge does), read the
# uploads again under the lock, remove the fork's objects, commit. An upload cannot complete after this, so its partial
# file can never become a photo; the files are deleted only once the commit has succeeded.
locks='public."user", public.shared_link'
[ "$fork_table" = true ] && locks="$locks, rufh.asset_upload"
[ "$legacy" = 1 ] && [ "$legacy_table" = true ] && locks="$locks, public.asset_upload"
# The fork charges an upload's full size to its owner when it starts. Give that back, as cancelling the upload does. A
# restore from Immich's web UI replaces the users and cuts the table's link to them: those users were never charged.
release_quota() {
  echo "UPDATE public.\"user\" o SET \"quotaUsageInBytes\" = greatest(o.\"quotaUsageInBytes\" - r.size, 0)
    FROM (SELECT u.\"ownerId\", sum(u.size) AS size FROM $1 u WHERE $UNOWNED GROUP BY 1) r WHERE o.id = r.\"ownerId\"
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE contype = 'f' AND conrelid = '$1'::regclass
        AND confrelid = 'public.\"user\"'::regclass);"
}
quota_sql=
# With both layouts present, the old one came with the restored users and is the one their usage counts.
if [ "$legacy" = 1 ] && [ "$legacy_table" = true ]; then quota_sql=$(release_quota public.asset_upload)
elif [ "$fork_table" = true ]; then quota_sql=$(release_quota rufh.asset_upload); fi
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
# Immich stores only the settings that differ from its defaults, so a section left empty goes too. The settings are the
# same ones `rufh-purge` removes (server/src/utils/rufh-schema.ts); rufh-schema.spec.ts keeps the two in step.
settings_sql="UPDATE public.system_metadata SET value = value #- '{backup,upload}' #- '{nightlyTasks,removeStaleUploads}'
  #- '{newVersionCheck,rufhEnabled}'
  WHERE key = 'system-config';
UPDATE public.system_metadata SET value = value - 'backup' WHERE key = 'system-config' AND value -> 'backup' = '{}';
UPDATE public.system_metadata SET value = value - 'nightlyTasks'
  WHERE key = 'system-config' AND value -> 'nightlyTasks' = '{}';
UPDATE public.system_metadata SET value = value - 'newVersionCheck'
  WHERE key = 'system-config' AND value -> 'newVersionCheck' = '{}';
DELETE FROM public.system_metadata WHERE key = 'rufh-release-check-state';"
removed_rows=
err=$(mktemp)
trap 'rm -f "$err"' EXIT
for attempt in $(seq 1 20); do
  if removed_rows=$(psql_ 2>"$err" <<SQL
BEGIN;
LOCK TABLE $locks IN ACCESS EXCLUSIVE MODE NOWAIT;
$(upload_query);
$quota_sql
DROP SCHEMA IF EXISTS rufh CASCADE;
$legacy_sql
$settings_sql
COMMIT;
SQL
  ); then
    break
  fi
  if grep -q 'could not obtain lock' "$err" && [ "$attempt" -lt 20 ]; then
    sleep 1
    continue
  fi
  cat "$err" >&2
  # A connection lost after COMMIT reports an error for a change that was made: look before saying which.
  left=$(sql "SELECT (SELECT count(*) FROM public.kysely_migrations WHERE name IN ($LEGACY)) +
    (to_regnamespace('rufh') IS NOT NULL)::int + ($FORK_SETTINGS)::int" 2>/dev/null) || left=unknown
  if [ "$left" = 0 ]; then
    echo "The database change was committed although psql reported an error; the uploads to remove are read again." >&2
    removed_rows=$rows
    break
  fi
  [ "$left" = unknown ] && die "the database change failed and its result could not be read; run the script again without --yes to see the state"
  die "the database change failed and was rolled back; nothing was changed"
done

# From here on the database has been changed.
die_changed() { echo "STOP: $*" >&2; exit 2; }
left=$(sql "SELECT (SELECT count(*) FROM public.kysely_migrations WHERE name IN ($LEGACY)) +
  (to_regnamespace('rufh') IS NOT NULL)::int + ($FORK_SETTINGS)::int") \
  || die_changed "the database was changed but could not be checked"
[ "$left" = 0 ] || die_changed "the database was changed but something of the fork is still in it"

# Drops any listed upload whose path a finished photo or video owns by now (the list read before the transaction, in
# the branch above, could be that old).
unowned_rows() {
  local row path esc values='' sep='' owned q="'"
  while IFS= read -r row; do
    [ -n "$row" ] || continue
    path=${row#* }
    esc=${path//$q/$q$q}
    values+="$sep('$esc')"; sep=,
  done <<< "$1"
  [ -n "$values" ] || return 0
  owned=$(sql "SELECT u.path FROM (VALUES $values) u(path) WHERE NOT ($UNOWNED)") || return 1
  while IFS= read -r row; do
    [ -n "$row" ] || continue
    grep -qxF -- "${row#* }" <<< "$owned" || printf '%s\n' "$row"
  done <<< "$1"
}
if ! checked=$(unowned_rows "$removed_rows"); then
  echo "The fork's database objects are removed, but the partial files could not be checked against the library, so" >&2
  echo "none was deleted. These were the fork's unfinished uploads; delete a file only if no photo in Immich uses it:" >&2
  while IFS= read -r row; do
    [ -n "$row" ] || continue
    rel=$(media_path "${row%% *}" "${row#* }")
    if [ -n "$rel" ] && [ -n "$UPLOAD_LOCATION" ]; then printf '    %s/%s\n' "$UPLOAD_LOCATION" "$rel" >&2
    else printf '    %s\n' "${row#* }" >&2; fi
  done <<< "$removed_rows"
  exit 2
fi
removed_rows=$checked

files=()
PROBE_FAILED=0
plan "$removed_rows" >/dev/null
[ "$PROBE_FAILED" = 0 ] || echo "Could not look into the upload location again; every listed file is treated as present." >&2
removed=0
if [ "$KEEP_FILES" = 0 ] && [ "${#files[@]}" -gt 0 ]; then
  left_files=$(in_media "" 'for f; do rm -f -- "/media/$f"; [ -e "/media/$f" ] && echo "$f"; done; exit 0' "${files[@]}") \
    || left_files=$(printf '%s\n' "${files[@]}")
  if [ -n "$left_files" ]; then
    echo
    echo "The fork's database objects are removed, but these partial files could not be deleted:" >&2
    while IFS= read -r f; do printf '    %s/%s\n' "$UPLOAD_LOCATION" "$f" >&2; done <<< "$left_files"
    echo "Delete them by hand. Standard Immich can start on this database." >&2
    exit 3
  fi
  removed=${#files[@]}
fi
# Only the folders left empty: a file still in rufh-partial is not an unfinished upload's (a photo may use it).
if [ "$KEEP_FILES" = 0 ] && [ -n "$UPLOAD_LOCATION" ]; then
  left_over=$(in_media "" '[ -d /media/rufh-partial ] || exit 0
    find /media/rufh-partial -depth -type d -empty -delete
    [ -d /media/rufh-partial ] && find /media/rufh-partial -type f | sed "s#^/media/##"; exit 0') \
    || left_over="(could not look into rufh-partial)"
  if [ -n "$left_over" ]; then
    echo
    echo "Left in place in rufh-partial (not unfinished uploads; a photo may use them):"
    while IFS= read -r f; do printf '    %s/%s\n' "$UPLOAD_LOCATION" "$f"; done <<< "$left_over"
  fi
fi
echo
echo "Removed $UPLOADS unfinished upload(s), $removed partial file(s) and the fork's database objects."
echo "Now change the server image to the standard Immich image of the fork's base release or newer, and start it."
