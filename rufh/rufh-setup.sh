#!/usr/bin/env bash
# Installs or removes the RUFH fork on an Immich Docker Compose installation. Run it on the Docker host, from the folder
# that holds Immich's docker-compose.yml and .env.
#
#   rufh/rufh-setup.sh                      asks what to do
#   rufh/rufh-setup.sh status               shows which server runs and what the fork has in the database
#   rufh/rufh-setup.sh install --tag TAG    backs up the database, then switches the server to the fork's release TAG
#   rufh/rufh-setup.sh uninstall            backs up the database, stops the server, removes everything the fork added
#                                           (rufh/revert-to-immich.sh) and starts standard Immich again
#
# Install writes one file next to your docker-compose.yml, docker-compose.override.yml (or compose.override.yaml), that
# sets the server image. Your own compose file and .env are not changed. Uninstall renames that file away.
#
# Options:
#   --tag TAG              the fork release to install, for example rufh-v30
#   --image REF            the full image to install instead of --tag
#   --yes                  do not ask before each step
#   --no-backup            skip the database backup (not recommended)
#   --compose-dir DIR      the folder with docker-compose.yml and .env (default: the current folder)
#   --server-service NAME  the server's service name (default immich-server)
#   --db-service NAME      the database's service name (default database)

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPOSITORY=ghcr.io/avonwilliams/rufh-for-immich-server
MARKER='# rufh-setup:'
ACTION=
TAG=
IMAGE=
YES=0
BACKUP=1
DIR=$PWD
SERVER_SVC=immich-server
DB_SVC=database

die() { echo "STOP: $*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    install|uninstall|status) ACTION=$1 ;;
    --tag) TAG=${2:?}; shift ;;
    --image) IMAGE=${2:?}; shift ;;
    --yes) YES=1 ;;
    --no-backup) BACKUP=0 ;;
    --compose-dir) DIR=${2:?}; shift ;;
    --server-service) SERVER_SVC=${2:?}; shift ;;
    --db-service) DB_SVC=${2:?}; shift ;;
    -h|--help) sed -n '2,/^[^#]/{/^#/p}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $1 (see --help)" ;;
  esac
  shift
done

DIR=$(cd "$DIR" && pwd)
dc() { docker compose --project-directory "$DIR" "$@"; }

confirm() {
  [ "$YES" = 1 ] && return 0
  local answer
  read -r -p "$1 [y/N] " answer < /dev/tty
  case "$answer" in y|Y|yes|YES) return 0 ;; *) echo "Stopped; nothing more was changed."; exit 1 ;; esac
}

# The compose file Docker Compose loads by default, and the override file it loads beside it.
MAIN=
for name in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do
  if [ -f "$DIR/$name" ]; then MAIN=$DIR/$name; break; fi
done
[ -n "$MAIN" ] || die "no docker-compose.yml in $DIR (use --compose-dir)"
main_name=$(basename "$MAIN")
OVERRIDE=$DIR/${main_name%.*}.override.${main_name##*.}
ENV_FILE=$DIR/.env
ours() { [ -f "$OVERRIDE" ] && head -1 "$OVERRIDE" | grep -q "^$MARKER"; }

docker compose version >/dev/null 2>&1 || die "Docker Compose v2 (docker compose) is needed"
dc config -q >/dev/null || die "docker compose cannot read the configuration in $DIR"

container() { # the running container of a service, by name
  local id
  id=$(dc ps -q "$1" 2>/dev/null | head -1)  # running containers only
  [ -n "$id" ] && docker inspect -f '{{.Name}}' "$id" | sed 's|^/||'
}
# The image of the server service in the resolved configuration (config --images also lists its dependencies).
service_image() {
  awk -v svc="  $SERVER_SVC:" '
    $0 == svc { inside = 1; next }
    inside && /^  [^ ]/ { exit }
    inside && /^    image: / { sub(/^    image: /, ""); gsub(/"/, ""); print; exit }'
}
configured_image() { dc config "$SERVER_SVC" 2>/dev/null | service_image; }
main_image() { docker compose --project-directory "$DIR" -f "$MAIN" config "$SERVER_SVC" 2>/dev/null | service_image; }
# The server's own container: the running one, else the service's stopped one. Never a one-off left by
# `docker compose run`, which may mount different storage.
server_container() {
  local candidate
  for candidate in $(dc ps -q "$SERVER_SVC" 2>/dev/null) $(dc ps -aq "$SERVER_SVC" 2>/dev/null); do
    case "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.oneoff"}}' "$candidate")" in
      [Tt]rue) ;;
      *) printf '%s' "$candidate"; return ;;
    esac
  done
}

# "<host folder or volume>|<folder in the container>" of the server's media mount. Read from the server's container
# when there is one (it names a volume by its real name), otherwise from the resolved configuration.
media_mount() {
  local id media mount
  id=$(server_container)
  if [ -n "$id" ]; then
    media=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$id" | sed -n 's/^IMMICH_MEDIA_LOCATION=//p' | tail -1)
    mount=$(docker inspect -f '{{range .Mounts}}{{.Destination}}|{{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}{{println}}{{end}}' "$id" \
      | awk -F'|' -v media="${media%/}" '
          (media != "" && $1 == media) || (media == "" && ($1 == "/data" || $1 == "/usr/src/app/upload")) { print $2 "|" $1; exit }')
    if [ -n "$mount" ]; then printf '%s\n' "$mount"; return; fi
  fi
  # The configuration names a volume by its key; its real name is under the top-level volumes.
  mount=$(dc config "$SERVER_SVC" 2>/dev/null | awk -v svc="  $SERVER_SVC:" '
    $0 == svc { inside = 1; next }
    inside && /^  [^ ]/ { inside = 0 }
    inside && /^ +IMMICH_MEDIA_LOCATION: / { sub(/^ +IMMICH_MEDIA_LOCATION: /, ""); gsub(/"/, ""); media = $0 }
    inside && /^ +source: / { sub(/^ +source: /, ""); gsub(/"/, ""); source = $0 }
    inside && /^ +target: / { sub(/^ +target: /, ""); gsub(/"/, ""); n++; src[n] = source; dst[n] = $0 }
    END {
      for (i = 1; i <= n; i++) if ((media != "" && dst[i] == media) || (media == "" && (dst[i] == "/data" || dst[i] == "/usr/src/app/upload"))) {
        print src[i] "|" dst[i]; exit
      }
    }')
  [ -n "$mount" ] || return 0
  local source=${mount%%|*} name
  if [ "${source#/}" = "$source" ]; then
    name=$(dc config 2>/dev/null | awk -v key="  $source:" '
      /^volumes:/ { top = 1; next }
      /^[^ ]/ { top = 0 }
      top && $0 == key { found = 1; next }
      top && found && /^  [^ ]/ { exit }
      top && found && /^    name: / { sub(/^    name: /, ""); gsub(/"/, ""); print; exit }')
    [ -n "$name" ] && source=$name
  fi
  printf '%s|%s\n' "$source" "${mount#*|}"
}
image_version() { # the Immich version an image is built from
  docker run --rm --entrypoint sh "$1" -c "sed -n 's/^ *\"version\": *\"\\([^\"]*\\)\".*/\\1/p' /usr/src/app/server/package.json | head -1"
}
is_fork_image() { docker run --rm --entrypoint sh "$1" -c 'test -f /usr/src/app/server/dist/controllers/asset-upload.controller.js'; }
version_gt() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }

env_value() { # one plain KEY=value line of .env, without running the file; an unquoted value ends at " #"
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

backup_note() { # where the backup of this run is, when one was taken
  [ "$BACKUP" = 0 ] && return 0
  printf ' The backup taken before this %s is the newest file in %s.' "$ACTION" "$DIR/rufh-backups"
}

backup() {
  [ "$BACKUP" = 1 ] || { echo "Database backup skipped (--no-backup)."; return 0; }
  local db user name file
  db=$(container "$DB_SVC") || true
  [ -n "$db" ] || die "the database service $DB_SVC is not running; start it (docker compose up -d $DB_SVC)"
  user=$(env_value DB_USERNAME)
  name=$(env_value DB_DATABASE_NAME)
  mkdir -p "$DIR/rufh-backups"
  file=$DIR/rufh-backups/immich-before-rufh-$ACTION-$(date -u +%Y%m%dT%H%M%SZ).sql.gz
  say "Backing up the database to $file"
  docker exec "$db" pg_dump --clean --if-exists --dbname="${name:-immich}" --username="${user:-postgres}" | gzip > "$file"
  gzip -t "$file" && [ "$(gzip -dc "$file" | head -c 100000 | grep -c 'PostgreSQL database dump')" -ge 1 ] \
    || die "the backup in $file is not a database dump; nothing was changed"
  echo "Backup written ($(du -h "$file" | cut -f1)). Restore it as Immich's documentation describes if you need to."
}

wait_healthy() {
  local id status
  for _ in $(seq 1 90); do
    id=$(server_container)  # a stopped one counts too, so a crash is seen at once
    if [ -n "$id" ]; then
      status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id")
      case "$status" in
        healthy) echo "The server is up."; return 0 ;;
        exited|dead) break ;;
      esac
    fi
    sleep 5
  done
  echo "The server did not become healthy. Its last log lines:" >&2
  dc logs --tail 40 "$SERVER_SVC" >&2 || true
  return 1
}

refused_by_immich() {
  dc logs "$SERVER_SVC" 2>&1 | grep -E "Migrations failed|Downgrades are not supported|previously executed migration"
}

do_status() {
  local server image
  image=$(configured_image)
  server=$(container "$SERVER_SVC") || true
  echo "Compose folder: $DIR"
  echo "Server image:   $image"
  if ours; then echo "Override:       $(basename "$OVERRIDE") (written by this script)"; fi
  if [ -n "$server" ]; then
    echo "Server:         running as $server"
    if docker exec "$server" sh -c 'command -v immich-admin >/dev/null' && is_fork_image "$image"; then
      docker exec "$server" immich-admin rufh-doctor || true
    fi
  else
    echo "Server:         not running"
  fi
}

do_install() {
  local server current base
  [ -n "$IMAGE" ] || {
    if [ -z "$TAG" ] && [ "$YES" = 0 ]; then read -r -p "Fork release tag to install (for example rufh-v30): " TAG < /dev/tty; fi
    [[ "$TAG" =~ ^rufh-v[0-9]+$ ]] || die "give the release tag, for example --tag rufh-v30"
    IMAGE=$REPOSITORY:$TAG
  }
  if [ -f "$OVERRIDE" ] && ! ours; then
    die "$(basename "$OVERRIDE") already exists and was not written by this script. Set the server image in it to $IMAGE yourself, as the README describes."
  fi
  server=$(container "$SERVER_SVC") || true
  [ -n "$server" ] || die "the Immich server is not running; start it first, so its version can be checked"

  say "Fetching $IMAGE"
  docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull "$IMAGE"
  is_fork_image "$IMAGE" || die "$IMAGE is not a build of the RUFH fork"
  base=$(image_version "$IMAGE")
  current=$(docker exec "$server" sh -c "sed -n 's/^ *\"version\": *\"\\([^\"]*\\)\".*/\\1/p' /usr/src/app/server/package.json | head -1")
  [ -n "$current" ] && [ -n "$base" ] || die "could not read the Immich version of the running server or of $IMAGE"
  echo "Running Immich: $current. The fork is based on Immich $base."
  if version_gt "$current" "$base"; then
    die "this server runs Immich $current, newer than the fork's base $base. Installing it would downgrade the database, which Immich refuses. Wait for a fork release based on $current or newer."
  fi

  echo
  echo "Install will: back up the database, write $(basename "$OVERRIDE") so $SERVER_SVC uses $IMAGE,"
  echo "and restart the server on it. It upgrades the database to Immich $base; going back to an older Immich"
  echo "afterwards needs the backup."
  confirm "Continue?"
  backup

  say "Switching the server to $IMAGE"
  local previous=
  if [ -f "$OVERRIDE" ]; then previous=$(mktemp); cp "$OVERRIDE" "$previous"; fi
  printf '%s points %s at the RUFH fork. Run rufh-setup.sh uninstall to go back.\nservices:\n  %s:\n    image: %s\n' \
    "$MARKER" "$SERVER_SVC" "$SERVER_SVC" "$IMAGE" > "$OVERRIDE"
  if [ "$(configured_image)" != "$IMAGE" ]; then
    if [ -n "$previous" ]; then mv "$previous" "$OVERRIDE"; else rm -f "$OVERRIDE"; fi
    die "Docker Compose did not pick up $(basename "$OVERRIDE"); nothing was changed"
  fi
  [ -z "$previous" ] || rm -f "$previous"
  dc up -d "$SERVER_SVC"
  wait_healthy || die "the fork did not start. To go back: rufh/rufh-setup.sh uninstall (or restore the backup)."
  server=$(container "$SERVER_SVC")
  docker exec "$server" immich-admin rufh-doctor || true
  say "Installed. Install the RUFH for Immich Android app from the releases page to use resumable uploads."
}

do_uninstall() {
  local image stock base fork_version stock_version db mount user name
  image=$(configured_image)
  if ours; then
    stock=$(main_image)
  elif [[ "$image" == *rufh* ]]; then
    die "the server image ($image) is set in your own compose files, not by this script. Change it back to the standard Immich image there, then run uninstall again to clean the database."
  else
    stock=$image
  fi
  [[ "$stock" != *rufh* ]] || die "the standard image in $(basename "$MAIN") is still a fork image ($stock)"

  # Compare the real versions before anything is stopped: a tag such as v3 or release says nothing on its own. The
  # newest version Immich recorded in the database is the one an older image would refuse.
  db=$(container "$DB_SVC") || die "the database service $DB_SVC is not running; start it (docker compose up -d $DB_SVC)"
  user=$(env_value DB_USERNAME)
  name=$(env_value DB_DATABASE_NAME)
  base=$(docker exec "$db" psql -At --username="${user:-postgres}" --dbname="${name:-immich}" \
    -c 'SELECT "version" FROM "version_history" ORDER BY "createdAt" DESC LIMIT 1') \
    || die "could not read the Immich version from the database"
  # Immich records its version only once a start has finished, so a fork start that upgraded the database and then
  # failed leaves the older version there. The fork image's own version covers that while the image is still here.
  if ours && docker image inspect "$image" >/dev/null 2>&1; then
    fork_version=$(image_version "$image")
    if [ -n "$fork_version" ] && { [ -z "$base" ] || version_gt "$fork_version" "$base"; }; then base=$fork_version; fi
  fi
  [ -n "$stock" ] || die "the server service has no image in $(basename "$MAIN"); set the standard Immich image there"
  say "Fetching $stock"
  # Always pull: a moving tag such as release or v3 may be stale on this machine.
  docker pull "$stock" || docker image inspect "$stock" >/dev/null 2>&1 || die "could not fetch $stock"
  stock_version=$(image_version "$stock")
  [ -n "$stock_version" ] || die "could not read the Immich version of $stock"
  if [ -n "$base" ] && version_gt "$base" "$stock_version"; then
    die "the standard image $stock is Immich $stock_version, older than Immich $base, which this database is or may already be upgraded to, so Immich would refuse it. Set IMMICH_VERSION in .env to v$base or newer, then run uninstall again."
  fi

  mount=$(media_mount)
  [ -n "$mount" ] || die "could not find the server's media folder in the Compose configuration"

  echo "Uninstall will: back up the database, stop $SERVER_SVC, remove the fork's unfinished uploads, partial files"
  echo "and database objects, then start standard Immich ($stock). Completed photos and videos are not touched."
  echo "Stop backups in the RUFH for Immich app first: an upload in progress starts again from the beginning."
  confirm "Continue?"
  backup

  db=$(container "$DB_SVC") || die "the database service $DB_SVC is not running"
  say "Stopping the server"
  dc stop "$SERVER_SVC"
  say "Removing the fork from the database"
  local status=0
  "$HERE/revert-to-immich.sh" --yes --env-file "$ENV_FILE" --db-container "$db" \
    --upload-location "${mount%%|*}" --media-location "${mount#*|}" || status=$?
  case "$status" in
    0) ;;
    3) echo "The database is reverted; the partial files listed above are left for you to delete." ;;
    2)
      echo "STOP: the database was changed but its state could not be checked (see the message above). The server is" >&2
      echo "stopped and was not started again." >&2
      echo "$(backup_note)" >&2
      exit 2
      ;;
    *)
      say "The clean-up stopped before changing the database (see its message above); starting the server again"
      dc start "$SERVER_SVC" || true
      die "uninstall stopped and the fork server was started again.$(backup_note)"
      ;;
  esac
  if ours; then
    mv "$OVERRIDE" "$OVERRIDE.rufh-disabled-$(date -u +%Y%m%dT%H%M%SZ)"
  fi
  say "Starting standard Immich"
  dc up -d "$SERVER_SVC"
  if ! wait_healthy || refused_by_immich; then
    die "standard Immich did not start cleanly; see the log above.$(backup_note)"
  fi
  say "Uninstalled. Standard Immich is running. Replace the RUFH for Immich app with the official Immich app."
}

if [ -z "$ACTION" ]; then
  echo "1) status   2) install the RUFH fork   3) uninstall it and go back to standard Immich"
  read -r -p "Choose 1, 2 or 3: " choice < /dev/tty
  case "$choice" in 1) ACTION=status ;; 2) ACTION=install ;; 3) ACTION=uninstall ;; *) die "no choice made" ;; esac
fi

case "$ACTION" in
  status) do_status ;;
  install) do_install ;;
  uninstall) do_uninstall ;;
esac
