#!/usr/bin/env bash
# Deploy, back up, restore, or remove the RUFH fork on an Immich Docker Compose setup.
# Run on the Docker host from the folder containing docker-compose.yml (or compose.yaml) and .env.
#
# Usage:
#   rufh/rufh-setup.sh                               interactive menu
#   rufh/rufh-setup.sh status                        show server, database, partial files, and backups
#   rufh/rufh-setup.sh backup                        stop services, take atomic DB snapshot, restart
#   rufh/rufh-setup.sh install --tag rufh-v36        pin by digest, snapshot, install/upgrade RUFH
#   rufh/rufh-setup.sh downgrade                     snapshot, strip RUFH DB objects, start standard Immich
#   rufh/rufh-setup.sh uninstall                     alias for downgrade
#   rufh/rufh-setup.sh restore --backup PATH         validate snapshot, restore DB and compose override
#   rufh/rufh-setup.sh purge-partials                delete unowned partial upload files in rufh-partial
#
# Each changing command first lists its steps, then explains each step and asks before doing it. With --auto it asks
# once, for the whole list, and then does every step; with --yes it never asks.
#
# Options:
#   --tag TAG              release tag (rufh-v<N>); downloads digest unless --digest/--digest-file set
#   --digest sha256:<hex>  pin ghcr.io/avonwilliams/rufh-for-immich-server@sha256:<64hex> directly
#   --digest-file FILE     read <repo>@sha256:<64hex> or sha256:<64hex> from local file
#   --image REF            digest-pinned image ref (<repo>@sha256:<64hex>; unpinned tags refused)
#   --backup PATH          snapshot directory or database.dump inside it (for restore)
#   --keep N               after a successful backup, install or downgrade, delete all but the newest N snapshots; the
#                          newest snapshot from before RUFH is always kept (default: delete nothing)
#   --auto                 ask once, before the first step, instead of before each step
#   --yes                  never ask: for scripts and automated tests (a database upgrade also needs --allow-upgrade)
#   --allow-upgrade        allow a step that upgrades the database to a newer Immich, which only a snapshot undoes
#   --compose-dir DIR      directory with compose file and .env (default: $PWD)
#   --server-service NAME  server Compose service name (default: immich-server)
#   --db-service NAME      database Compose service name (default: database)
#   -h, --help             show this help and exit

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPOSITORY=ghcr.io/avonwilliams/rufh-for-immich-server
RELEASE_BASE_URL=https://github.com/AvonWilliams/rufh-for-immich/releases/download
MARKER='# rufh-setup:'
DIGEST_RE='^sha256:[0-9a-f]{64}$'
PINNED_RE='^[^[:space:]@]+@sha256:[0-9a-f]{64}$'

ACTION='' TAG='' DIGEST='' DIGEST_FILE='' IMAGE='' BACKUP_PATH='' KEEP='' YES=0 AUTO=0 ALLOW_UPGRADE=0
DIR=$PWD SERVER_SVC=immich-server DB_SVC=database
MAIN='' OVERRIDE='' ENV_FILE='' BACKUPS_DIR='' LOCK_FILE='' IN_PROGRESS_FILE=''
DB_USER=postgres DB_NAME=immich DB_CONTAINER='' RUNNING_VERSION=''
TARGET_IMAGE='' TARGET_IMAGE_ID='' SNAPSHOT_DIR='' VALIDATED_SNAPSHOT_DIR=''
POLL_SLEEP=${RUFH_POLL_SLEEP:-5}
QUIESCE_TIMEOUT=${RUFH_QUIESCE_TIMEOUT:-30}
TMP_PATHS=() PLAN=() STEP=0
# 1 while services are stopped and nothing has been changed yet: however the script ends then, it starts them again
UNCHANGED=0

die() { echo "STOP: $*" >&2; exit 1; }
warn() { echo "WARN: $*" >&2; }
say() { printf '\n== %s\n' "$*"; }
register_tmp() { TMP_PATHS+=("$1"); }
cleanup() {
  local rc=$? p
  for p in "${TMP_PATHS[@]:-}"; do if [ -n "$p" ]; then rm -rf "$p"; fi; done
  if [ "$UNCHANGED" = 1 ]; then
    warn "nothing was changed; restarting the stopped services..."
    if dc up -d; then clear_in_progress; else warn "Could not restart services automatically; run 'docker compose up -d' manually."; fi
  fi
  return "$rc"
}
trap cleanup EXIT
interrupted() {
  trap '' INT TERM
  [ "$UNCHANGED" = 1 ] || [ ! -f "$IN_PROGRESS_FILE" ] || echo "Interrupted: Immich may be stopped. Run the same command again, or start the services with: docker compose up -d" >&2
  exit 130
}
trap interrupted INT TERM

while [ $# -gt 0 ]; do
  case "$1" in
    install|downgrade|uninstall|backup|restore|status|purge-partials)
      [ -z "$ACTION" ] || die "multiple subcommands given: $ACTION and $1"; ACTION=$1 ;;
    --tag) [ $# -ge 2 ] || die "--tag requires a value"; TAG=$2; shift ;;
    --digest) [ $# -ge 2 ] || die "--digest requires a value"; DIGEST=$2; shift ;;
    --digest-file) [ $# -ge 2 ] || die "--digest-file requires a value"; DIGEST_FILE=$2; shift ;;
    --image) [ $# -ge 2 ] || die "--image requires a value"; IMAGE=$2; shift ;;
    --backup) [ $# -ge 2 ] || die "--backup requires a value"; BACKUP_PATH=$2; shift ;;
    --keep) [ $# -ge 2 ] || die "--keep requires a value"; KEEP=$2; shift ;;
    --yes) YES=1 ;;
    --auto) AUTO=1 ;;
    --allow-upgrade) ALLOW_UPGRADE=1 ;;
    --compose-dir) [ $# -ge 2 ] || die "--compose-dir requires a value"; DIR=$2; shift ;;
    --server-service) [ $# -ge 2 ] || die "--server-service requires a value"; SERVER_SVC=$2; shift ;;
    --db-service) [ $# -ge 2 ] || die "--db-service requires a value"; DB_SVC=$2; shift ;;
    -h|--help) sed -n '2,/^[^#]/{/^#/p}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $1 (see --help)" ;;
  esac
  shift
done

[ "$AUTO" = 0 ] || [ "$YES" = 0 ] || die "--auto asks once and --yes never asks: give only one of them"
if [ -n "$KEEP" ]; then
  [[ "$KEEP" =~ ^[1-9][0-9]{0,5}$ ]] || die "--keep needs a positive number: $KEEP"
  case "$ACTION" in backup|install|downgrade|uninstall) ;; *) die "--keep is only for backup, install and downgrade" ;; esac
fi

[ -d "$DIR" ] || die "compose directory does not exist: $DIR"
DIR=$(cd "$DIR" && pwd)
BACKUPS_DIR="$DIR/rufh-backups"
LOCK_FILE="$BACKUPS_DIR/.rufh-setup.lock"
IN_PROGRESS_FILE="$BACKUPS_DIR/.in-progress"

dc() { docker compose --project-directory "$DIR" "$@" 9>&-; }

confirm() {
  [ "$YES" = 1 ] && return 0
  [ -r /dev/tty ] || die "no TTY available; pass --yes"
  local answer
  read -r -p "$1 [y/N] " answer < /dev/tty
  case "$answer" in y|Y|yes|YES) return 0 ;; *) echo "Aborted; no further changes were made."; exit 1 ;; esac
}

# Lists the steps of this command. With --auto, the only question is asked here.
plan() {
  local i
  PLAN=("$@") STEP=0
  printf '\n%s will take these steps:\n' "$ACTION"
  for i in "${!PLAN[@]}"; do printf '  %d. %s\n' $((i + 1)) "${PLAN[$i]}"; done
  if [ "$AUTO" = 1 ]; then confirm "Take all ${#PLAN[@]} steps without asking again?"
  elif [ "$YES" = 0 ]; then echo "You will be asked before each step."; fi
}

# Starts the next step of the plan: says what it does and, without --auto or --yes, asks first.
step() {
  STEP=$((STEP + 1))
  say "Step $STEP of ${#PLAN[@]}: ${PLAN[$((STEP - 1))]}"
  [ "$AUTO" = 1 ] || confirm "Take this step?"
}

# A database upgrade is never part of an approved plan: it shows only after a download, and only a snapshot undoes it.
confirm_upgrade() {
  [ "$ALLOW_UPGRADE" = 0 ] || return 0
  [ "$YES" = 0 ] || die "refusing database upgrade with --yes; pass --allow-upgrade to proceed"
  confirm "$1"
}

fmt_bytes() {
  awk -v b="${1:-0}" 'BEGIN {
    if (b >= 1073741824) printf "%.2f GiB", b / 1073741824
    else if (b >= 1048576) printf "%.2f MiB", b / 1048576
    else if (b >= 1024) printf "%.1f KiB", b / 1024
    else printf "%d B", b
  }'
}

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

meta_value() { sed -n "s/^${2}=//p" "$1" | head -1; }
ours() { [ -f "$OVERRIDE" ] && [ ! -L "$OVERRIDE" ] && head -1 "$OVERRIDE" | grep -q "^$MARKER"; }

init_compose() {
  local name main_name u n
  for name in compose.yaml compose.yml docker-compose.yml docker-compose.yaml; do # in the order Compose looks for them
    [ -f "$DIR/$name" ] && { MAIN=$DIR/$name; break; }
  done
  [ -n "$MAIN" ] || die "no compose file found in $DIR (use --compose-dir)"
  main_name=$(basename "$MAIN")
  OVERRIDE=$DIR/${main_name%.*}.override.${main_name##*.}
  ENV_FILE=$DIR/.env
  [ -f "$ENV_FILE" ] || die ".env not found in $DIR (use --compose-dir)"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 (docker compose) is required"
  dc config -q >/dev/null || die "docker compose cannot read the configuration in $DIR"
  u=$(env_value DB_USERNAME); DB_USER=${u:-postgres}
  n=$(env_value DB_DATABASE_NAME); DB_NAME=${n:-immich}
}

ensure_backups_dir() {
  [ ! -L "$BACKUPS_DIR" ] || die "refusing symlink for backup directory: $BACKUPS_DIR"
  [ ! -e "$BACKUPS_DIR" ] || [ -d "$BACKUPS_DIR" ] || die "backup path is not a directory: $BACKUPS_DIR"
  (umask 077; mkdir -p "$BACKUPS_DIR")
  [ ! -L "$BACKUPS_DIR" ] || die "refusing symlink for backup directory: $BACKUPS_DIR"
  chmod 0700 "$BACKUPS_DIR"
}

check_in_progress() {
  if [ -L "$IN_PROGRESS_FILE" ]; then warn "refusing symlink at $IN_PROGRESS_FILE"
  elif [ -f "$IN_PROGRESS_FILE" ]; then
    warn "previous operation may have been interrupted ($IN_PROGRESS_FILE exists):"
    sed 's/^/  /' "$IN_PROGRESS_FILE" >&2 || true
  fi
}

write_in_progress() {
  local act=$1 snap=${2:-} ts
  ensure_backups_dir
  [ ! -L "$IN_PROGRESS_FILE" ] || die "refusing symlink at $IN_PROGRESS_FILE"
  ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  (umask 077; printf 'ACTION=%s\nTIMESTAMP=%s\nSNAPSHOT=%s\n' "$act" "$ts" "$snap" > "$IN_PROGRESS_FILE")
  chmod 0600 "$IN_PROGRESS_FILE"
}

clear_in_progress() { if [ ! -L "$IN_PROGRESS_FILE" ]; then rm -f "$IN_PROGRESS_FILE"; fi; }

acquire_lock() {
  ensure_backups_dir
  [ ! -L "$LOCK_FILE" ] || die "refusing symlink at $LOCK_FILE"
  (umask 077; [ -e "$LOCK_FILE" ] || : > "$LOCK_FILE")
  [ ! -L "$LOCK_FILE" ] || die "refusing symlink at $LOCK_FILE"
  chmod 0600 "$LOCK_FILE"
  exec 9>>"$LOCK_FILE"
  flock -n 9 || die "another rufh-setup.sh operation is already running (lock held: $LOCK_FILE)"
  check_in_progress
}

container() {
  local id; id=$(dc ps -q "$1" 2>/dev/null | head -1)
  [ -n "$id" ] && docker inspect -f '{{.Name}}' "$id" | sed 's|^/||'
}

server_container() {
  local candidate oneoff
  for candidate in $(dc ps -q "$SERVER_SVC" 2>/dev/null) $(dc ps -aq "$SERVER_SVC" 2>/dev/null); do
    oneoff=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.oneoff"}}' "$candidate" 2>/dev/null || true)
    case "$oneoff" in [Tt]rue) ;; *) printf '%s' "$candidate"; return 0 ;; esac
  done
}

service_image() {
  awk -v svc="  $1:" '/^services:/ { in_svcs = 1; next } /^[^ ]/ { in_svcs = 0; inside = 0 }
    in_svcs && $0 == svc { inside = 1; next } inside && /^  [^ ]/ { exit }
    inside && /^    image: / { sub(/^    image: /, ""); gsub(/["'\'' ]/, ""); print; exit }'
}
configured_image() { dc config 2>/dev/null | service_image "$SERVER_SVC"; }
main_image() { docker compose --project-directory "$DIR" -f "$MAIN" config 2>/dev/null 9>&- | service_image "$SERVER_SVC"; }

config_service_images() {
  dc config 2>/dev/null | awk '/^services:/ { in_svcs = 1; next } /^[^ ]/ { in_svcs = 0 }
    in_svcs && /^  [A-Za-z0-9_.-]+:/ { svc = $1; sub(/:$/, "", svc); next }
    in_svcs && svc != "" && /^    image: / {
      img = $0; sub(/^    image: /, "", img); gsub(/["'\'' ]/, "", img); print svc " " img; svc = ""
    }'
}

media_mount() {
  local id media mount source name
  id=$(server_container)
  if [ -n "$id" ]; then
    media=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null | sed -n 's/^IMMICH_MEDIA_LOCATION=//p' | tail -1)
    mount=$(docker inspect -f '{{range .Mounts}}{{.Destination}}|{{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}{{println}}{{end}}' "$id" 2>/dev/null \
      | awk -F'|' -v media="${media%/}" '(media != "" && $1 == media) || (media == "" && ($1 == "/data" || $1 == "/usr/src/app/upload")) { print $2 "|" $1; exit }')
    [ -n "$mount" ] && { printf '%s\n' "$mount"; return 0; }
  fi
  mount=$(dc config 2>/dev/null | awk -v svc="  $SERVER_SVC:" '
    /^services:/ { in_svcs = 1; next } /^[^ ]/ { in_svcs = 0; inside = 0 }
    in_svcs && $0 == svc { inside = 1; next } inside && /^  [^ ]/ { inside = 0 }
    inside && /^ +IMMICH_MEDIA_LOCATION: / { sub(/^ +IMMICH_MEDIA_LOCATION: /, ""); gsub(/["'\'']/, ""); sub(/\/$/, ""); media = $0 }
    inside && /^ +source: / { sub(/^ +source: /, ""); gsub(/["'\'']/, ""); source = $0 }
    inside && /^ +target: / { sub(/^ +target: /, ""); gsub(/["'\'']/, ""); n++; src[n] = source; dst[n] = $0; source = "" }
    END { for (i = 1; i <= n; i++) if (src[i] != "" && ((media != "" && dst[i] == media) || (media == "" && (dst[i] == "/data" || dst[i] == "/usr/src/app/upload")))) { print src[i] "|" dst[i]; exit } }')
  [ -n "$mount" ] || return 0
  source=${mount%%|*}
  if [ "${source#/}" = "$source" ]; then
    name=$(dc config 2>/dev/null | awk -v key="  $source:" '/^volumes:/ { top = 1; next } /^[^ ]/ { top = 0 }
      top && $0 == key { found = 1; next } top && found && /^  [^ ]/ { exit }
      top && found && /^    name: / { sub(/^    name: /, ""); gsub(/"/, ""); print; exit }')
    [ -n "$name" ] && source=$name
  fi
  printf '%s|%s\n' "$source" "${mount#*|}"
}

psql_exec() { docker exec -i "$1" psql -X -q -U "$DB_USER" -d "$DB_NAME" -At -v ON_ERROR_STOP=1 -c "$2"; }
db_latest_version() { psql_exec "$DB_CONTAINER" 'SELECT "version" FROM "version_history" ORDER BY "createdAt" DESC LIMIT 1'; }
running_server_version() { docker exec "$1" sh -c "sed -n 's/^ *\"version\": *\"\\([^\"]*\\)\".*/\\1/p' /usr/src/app/server/package.json | head -1"; }
# Runs a command in an image only to read from it: no network, no writable disk, no privileges.
in_image() { docker run --rm --network none --read-only --cap-drop ALL --entrypoint sh "$1" -c "$2"; }
image_version() { in_image "$1" "sed -n 's/^ *\"version\": *\"\\([^\"]*\\)\".*/\\1/p' /usr/src/app/server/package.json | head -1"; }
is_fork_image() { in_image "$1" 'test -f /usr/src/app/server/dist/controllers/asset-upload.controller.js'; }
version_gt() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }
image_tag() { local last=${1%%@*}; last=${last##*/}; [[ "$last" == *:* ]] && printf '%s' "${last#*:}"; }
norm_pinned() {
  local repo=${1%@*} dig=${1##*@} tail
  tail=${repo##*/}
  if [[ "$tail" == *:* ]]; then repo="${repo%:"${tail#*:}"}"; fi
  repo=${repo#docker.io/library/}; repo=${repo#docker.io/}
  printf '%s@%s' "$repo" "$dig"
}
has_repo_digest() {
  local want line; want=$(norm_pinned "$1")
  while IFS= read -r line; do
    [ -n "$line" ] && [ "$(norm_pinned "$line")" = "$want" ] && return 0
  done < <(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1" 2>/dev/null)
  return 1
}
non_db_services() { dc config --services 2>/dev/null | awk -v db="$DB_SVC" '$0 != "" && $0 != db'; }
refused_by_immich() {
  local since=${1:-}
  if [ -n "$since" ]; then dc logs --since "$since" "$SERVER_SVC" 2>&1
  else dc logs --tail 100 "$SERVER_SVC" 2>&1; fi | grep -Eq "Migrations failed|Downgrades are not supported|previously executed migration"
}

image_digest() {
  local img=$1
  if [[ "$img" == *@sha256:* ]]; then printf '%s' "${img##*@}"
  elif [ -n "$img" ]; then
    docker image inspect --format '{{index .RepoDigests 0}}' "$img" 2>/dev/null \
      | sed -n 's/^.*@\(sha256:[0-9a-f]\{64\}\)$/\1/p' || true
  fi
}

check_db_ready() {
  DB_CONTAINER=$(container "$DB_SVC") || true
  [ -n "$DB_CONTAINER" ] || die "database service $DB_SVC is not running; start it first"
  psql_exec "$DB_CONTAINER" 'SELECT 1' >/dev/null || die "cannot reach database $DB_NAME as $DB_USER in $DB_CONTAINER"
  [ "$(psql_exec "$DB_CONTAINER" "SELECT to_regclass('public.kysely_migrations') IS NOT NULL")" = t ] \
    || die "$DB_NAME in $DB_CONTAINER is not an Immich database (public.kysely_migrations missing)"
}

check_disk_space() {
  ensure_backups_dir
  local db_bytes need_kib avail_kib
  db_bytes=$(psql_exec "$DB_CONTAINER" 'SELECT pg_database_size(current_database())') || die "could not query database size"
  [[ "$db_bytes" =~ ^[0-9]+$ ]] || die "unexpected pg_database_size output: $db_bytes"
  need_kib=$(( (db_bytes * 2 + 1023) / 1024 ))
  [ "$need_kib" -lt 262144 ] && need_kib=262144
  avail_kib=$(df -Pk "$BACKUPS_DIR" | awk 'NR==2 {print $4}')
  [[ "$avail_kib" =~ ^[0-9]+$ ]] || die "could not read available disk space for $BACKUPS_DIR"
  [ "$avail_kib" -ge "$need_kib" ] || die "insufficient disk space in $BACKUPS_DIR: ${avail_kib} KiB available, need >= ${need_kib} KiB"
}

check_dependencies() {
  local fork_base=$1 base_major=${1%%.*} svc img tag major
  while read -r svc img; do
    [ -n "$svc" ] && [ -n "$img" ] || continue
    tag=$(image_tag "$img" || true); major=''
    if [ "$svc" = "$DB_SVC" ] || [[ "$img" == *postgres* ]] || [[ "$img" == *pgvecto* ]] || [[ "$img" == *vectorchord* ]]; then
      if [[ "$tag" =~ (^|[-_])pg([0-9]+) ]]; then major=${BASH_REMATCH[2]}
      elif [[ "$tag" =~ ^v?([0-9]+)([.-]|$) ]]; then major=${BASH_REMATCH[1]}; fi
      if [ -z "$major" ]; then warn "could not determine PostgreSQL major version from $img"
      elif [ "$major" -lt 14 ]; then die "PostgreSQL $major ($img) is unsupported; PostgreSQL 14+ is required"
      elif [ "$major" -ne 14 ]; then warn "PostgreSQL $major ($img) detected; RUFH is tested against PostgreSQL 14 (continuing)"; fi
    elif [ "$svc" = redis ] || [ "$svc" = valkey ] || [[ "$img" == *redis* ]] || [[ "$img" == *valkey* ]]; then
      [[ "$tag" =~ ^v?([0-9]+)([.-]|$) ]] && major=${BASH_REMATCH[1]}
      if [[ "$img" == *valkey* ]]; then [ -n "$major" ] || warn "could not determine Valkey version from $img"
      elif [ -z "$major" ]; then warn "could not determine Redis major version from $img"
      elif [ "$major" -lt 6 ]; then die "Redis $major ($img) is unsupported; Redis 6+ or Valkey is required"; fi
    elif [ "$svc" = immich-machine-learning ] || [[ "$img" == *immich-machine-learning* ]]; then
      [[ "$tag" =~ ^v?([0-9]+)([.-]|$) ]] && major=${BASH_REMATCH[1]}
      if [ -z "$major" ]; then warn "could not determine machine-learning major version from $img (fork base $fork_base)"
      elif [ -n "$base_major" ] && [ "$major" != "$base_major" ]; then
        warn "machine-learning image $img (major $major) differs from fork base $fork_base (major $base_major)"
      fi
    fi
  done < <(config_service_images)
}

parse_digest_spec() {
  local line
  line=$(printf '%s\n' "$1" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | awk 'NF && $0 !~ /^#/ { print $1; exit }')
  if [[ "$line" =~ $PINNED_RE ]]; then printf '%s' "$line"
  elif [[ "$line" =~ $DIGEST_RE ]]; then printf '%s@%s' "$REPOSITORY" "$line"
  else die "invalid digest format: ${line:-<empty>} (expected sha256:<64hex> or <repo>@sha256:<64hex>)"; fi
}

# Reads the target image from the options, without downloading anything. With --tag, fetch_target_image reads it later.
resolve_target_image() {
  if [ -n "$IMAGE" ] && { [ -n "$TAG" ] || [ -n "$DIGEST" ] || [ -n "$DIGEST_FILE" ]; }; then
    die "cannot combine --image with --tag, --digest, or --digest-file"
  fi
  [ -z "$DIGEST" ] || [ -z "$DIGEST_FILE" ] || die "cannot combine --digest and --digest-file"
  [ -z "$TAG" ] || [[ "$TAG" =~ ^rufh-v[0-9]+$ ]] || die "invalid --tag '$TAG' (expected ^rufh-v[0-9]+$, e.g. rufh-v36)"

  if [ -n "$IMAGE" ]; then
    [[ "$IMAGE" =~ $PINNED_RE ]] || die "--image must be digest-pinned (<repo>@sha256:<64hex>); unpinned tags are refused: $IMAGE"
    TARGET_IMAGE=$IMAGE
  elif [ -n "$DIGEST" ]; then
    [[ "$DIGEST" =~ $DIGEST_RE ]] || die "invalid --digest '$DIGEST' (expected sha256:<64hex>)"
    TARGET_IMAGE="$REPOSITORY@$DIGEST"
  elif [ -n "$DIGEST_FILE" ]; then
    [ -f "$DIGEST_FILE" ] && [ -r "$DIGEST_FILE" ] || die "digest file not readable: $DIGEST_FILE"
    TARGET_IMAGE=$(parse_digest_spec "$(cat "$DIGEST_FILE")")
  else
    if [ -z "$TAG" ] && [ "$YES" = 0 ] && [ -r /dev/tty ]; then
      read -r -p "Fork release tag to install (for example rufh-v36): " TAG < /dev/tty
    fi
    [[ "$TAG" =~ ^rufh-v[0-9]+$ ]] || die "give --tag rufh-v<N>, --digest, --digest-file, or --image"
  fi
}

# Whether a GitHub CLI new enough to verify a release asset is installed and signed in.
gh_verifies() {
  local version
  version=$(gh --version 2>/dev/null | head -1 | sed -n 's/.* \([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' || true)
  [ -n "$version" ] && [ "$(printf '%s\n%s\n' 2.81.0 "$version" | sort -V | head -1)" = 2.81.0 ] && gh auth status >/dev/null 2>&1
}

# Downloads the digest file of --tag and, when gh_verifies, checks it.
fetch_target_image() {
  local url="$RELEASE_BASE_URL/$TAG/rufh-server-$TAG.digest" raw digest_dir digest_file gh_output release_repo
  say "Fetching digest from $url"
  digest_dir=$(mktemp -d) || die "could not create temporary digest directory"
  register_tmp "$digest_dir"
  digest_file=$digest_dir/rufh-server-$TAG.digest
  curl -fsSL "$url" -o "$digest_file" || die "failed to download digest file from $url"
  raw=$(cat "$digest_file")
  release_repo=${RELEASE_BASE_URL#https://github.com/}; release_repo=${release_repo%/releases/download}
  if gh_verifies; then
    gh_output=$(gh release verify-asset "$TAG" "$digest_file" -R "$release_repo" 2>&1) \
      || die "GitHub could not verify $TAG's server digest file, so it is not used: $gh_output"
    say "Verified the release attestation of $TAG's server digest file."
  else
    warn "the digest file of $TAG is unverified: this needs GitHub CLI 2.81 or newer, signed in. To check it by hand, follow the Optional step in README.md, then install with --digest-file. Continuing."
  fi
  TARGET_IMAGE=$(parse_digest_spec "$raw")
  [ "${TARGET_IMAGE%@*}" = "$REPOSITORY" ] || die "the digest file of $TAG names another image: $TARGET_IMAGE (expected $REPOSITORY)"
}

pull_and_verify_target_image() {
  if ! has_repo_digest "$TARGET_IMAGE"; then
    say "Pulling $TARGET_IMAGE"
    docker pull "$TARGET_IMAGE" || die "failed to pull $TARGET_IMAGE"
  fi
  has_repo_digest "$TARGET_IMAGE" || die "RepoDigests verification failed: $TARGET_IMAGE not in local RepoDigests"
  TARGET_IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$TARGET_IMAGE" 2>/dev/null || true)
  [ -n "$TARGET_IMAGE_ID" ] || die "could not inspect image ID for $TARGET_IMAGE"
  is_fork_image "$TARGET_IMAGE" || die "$TARGET_IMAGE is not a build of the RUFH fork"
}

confirm_all_stopped() {
  local svcs=() svc still others i
  mapfile -t svcs < <(non_db_services)
  for i in $(seq 1 "$QUIESCE_TIMEOUT"); do
    still=()
    for svc in "${svcs[@]:-}"; do
      if [ -n "$svc" ] && [ -n "$(dc ps -q "$svc" 2>/dev/null)" ]; then still+=("$svc"); fi
    done
    others=$(psql_exec "$DB_CONTAINER" "SELECT count(*) FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'" 2>/dev/null || echo err)
    [ "${#still[@]}" -eq 0 ] && [ "$others" = 0 ] && return 0
    [ "$i" -lt "$QUIESCE_TIMEOUT" ] && [ "$POLL_SLEEP" -gt 0 ] && sleep 1
  done
  echo "STOP: services did not quiesce within ${QUIESCE_TIMEOUT}s (running: ${still[*]:-none}; active DB connections: ${others:-unknown})" >&2
  return 1
}

stop_non_db_services() {
  local svcs=()
  mapfile -t svcs < <(non_db_services)
  if [ "${#svcs[@]}" -gt 0 ]; then
    say "Stopping services: ${svcs[*]}"
    dc stop "${svcs[@]}" || return 1
  fi
  confirm_all_stopped
}

# The plan's text for stop_services and take_snapshot.
stop_text() {
  local svcs=()
  mapfile -t svcs < <(non_db_services)
  printf 'Stop every service of this Compose project except the database (%s): %s. Nothing can then write to the database while it is copied. Immich is offline until a later step starts it again.' \
    "$DB_SVC" "${svcs[*]:-(none)}"
}
snapshot_text() {
  printf 'Copy the database into a new snapshot in %s and check the copy.' "$BACKUPS_DIR"
}
keep_text() {
  printf 'Delete all but the newest %s snapshots in %s. The newest snapshot from before RUFH is always kept.' "$KEEP" "$BACKUPS_DIR"
}

stop_services() {
  local act=$1
  write_in_progress "$act" ""
  UNCHANGED=1
  if ! stop_non_db_services; then
    die "$act aborted before taking a snapshot because services did not stop or external database clients remained connected. Close any external database clients (for example psql, pgAdmin, or backup tools) and retry."
  fi
}

take_snapshot() {
  local direction=$1 ts tmp final cur_image cur_image_id cur_digest cur_ver had_override had_rufh srv_id
  ensure_backups_dir
  cur_image=$(configured_image || true)
  srv_id=$(server_container || true)
  cur_image_id=''
  [ -n "$srv_id" ] && cur_image_id=$(docker inspect -f '{{.Image}}' "$srv_id" 2>/dev/null || true)
  [ -z "$cur_image_id" ] && [ -n "$cur_image" ] && cur_image_id=$(docker image inspect -f '{{.Id}}' "$cur_image" 2>/dev/null || true)
  cur_digest=$(image_digest "$cur_image")
  cur_ver=${RUNNING_VERSION:-$(db_latest_version 2>/dev/null || true)}
  had_override=0; [ -f "$OVERRIDE" ] && [ ! -L "$OVERRIDE" ] && had_override=1
  had_rufh=0
  [ "$(psql_exec "$DB_CONTAINER" "SELECT (to_regnamespace('rufh') IS NOT NULL)::int" 2>/dev/null || echo 0)" = 1 ] && had_rufh=1

  ts=$(date -u +%Y%m%dT%H%M%SZ)
  tmp="$BACKUPS_DIR/.tmp-snapshot-${direction}-${ts}-$$"
  final="$BACKUPS_DIR/snapshot-${direction}-${ts}"
  { [ -e "$final" ] || [ -L "$final" ]; } && final="${final}-$$"
  register_tmp "$tmp"

  say "Taking atomic database snapshot ($direction)"
  (umask 077; mkdir -m 0700 "$tmp")
  (umask 077; docker exec "$DB_CONTAINER" pg_dump -Fc --dbname="$DB_NAME" --username="$DB_USER" > "$tmp/database.dump") \
    || die "pg_dump failed while creating snapshot"
  [ -s "$tmp/database.dump" ] || die "snapshot database.dump is empty"
  docker exec -i "$DB_CONTAINER" pg_restore --list < "$tmp/database.dump" >/dev/null \
    || die "snapshot database.dump failed pg_restore --list check"
  (umask 077; cd "$tmp" && sha256sum database.dump > database.dump.sha256)
  [ "$had_override" = 1 ] && (umask 077; cp "$OVERRIDE" "$tmp/override.yml"; chmod 0600 "$tmp/override.yml")
  (umask 077; printf 'IMAGE=%s\nIMAGE_ID=%s\nDIGEST=%s\nIMMICH_VERSION=%s\nDIRECTION=%s\nTIMESTAMP=%s\nDB_NAME=%s\nDB_USER=%s\nHAD_OVERRIDE=%s\nHAD_RUFH=%s\n' \
    "$cur_image" "$cur_image_id" "$cur_digest" "$cur_ver" "$direction" "$ts" "$DB_NAME" "$DB_USER" "$had_override" "$had_rufh" > "$tmp/snapshot.meta")
  chmod 0600 "$tmp/database.dump" "$tmp/database.dump.sha256" "$tmp/snapshot.meta"
  chmod 0700 "$tmp"
  mv "$tmp" "$final"
  SNAPSHOT_DIR=$final
  write_in_progress "$ACTION" "$SNAPSHOT_DIR"
  echo "Snapshot saved: $SNAPSHOT_DIR ($(fmt_bytes "$(wc -c < "$SNAPSHOT_DIR/database.dump")"))"
}

# Runs only after the operation succeeded, so a failed one never costs a snapshot.
finish_snapshots() {
  local dir ts count=0 kept=0 kib=0 pre_rufh='' list
  list=$(for dir in "$BACKUPS_DIR"/snapshot-*/; do
    dir=${dir%/}
    [ ! -L "$dir" ] && [ -f "$dir/snapshot.meta" ] || continue
    ts=$(meta_value "$dir/snapshot.meta" TIMESTAMP)
    [ -z "$ts" ] || printf '%s\t%s\n' "$ts" "$dir"
  done | LC_ALL=C sort -r)
  while IFS=$'\t' read -r ts dir; do
    [ -n "$dir" ] || continue
    count=$((count + 1))
    if [ -z "$pre_rufh" ] && [ "$(meta_value "$dir/snapshot.meta" HAD_RUFH)" = 0 ]; then pre_rufh=$dir
    elif [ -n "$KEEP" ] && [ "$count" -gt "$KEEP" ] && [ "$dir" != "$SNAPSHOT_DIR" ]; then
      if rm -rf -- "$dir"; then echo "Deleted old snapshot: $dir"; continue; fi
      warn "could not delete $dir"
    fi
    kept=$((kept + 1)); kib=$((kib + $(du -sk "$dir" | cut -f1)))
  done <<< "$list"
  echo "Snapshots: $kept ($(fmt_bytes $((kib * 1024)))) in $BACKUPS_DIR"
  [ -n "$KEEP" ] || echo "Old snapshots are never deleted unless you pass --keep N."
}

# Immich holds this lock (DatabaseLock.Migrations) while it updates extensions, reindexes and migrates. That can take far
# longer than its health check allows on a large library, and stopping it there would only throw the work away.
migrating() {
  [ "$(psql_exec "$DB_CONTAINER" "SELECT count(*) FROM pg_locks l JOIN pg_database d ON d.oid = l.database
    WHERE d.datname = current_database() AND l.locktype = 'advisory' AND l.objid = 200 AND l.granted" 2>/dev/null)" = 1 ]
}

wait_healthy() {
  local id info status restarts unhealthy=0 i=0 polls=0
  while [ "$i" -lt 90 ]; do
    id=$(server_container || true)
    if [ -n "$id" ]; then
      info=$(docker inspect -f '{{if ne .State.Status "running"}}{{.State.Status}}{{else if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}} {{.RestartCount}}' "$id" 2>/dev/null || true)
      read -r status restarts <<< "$info"
      case "$status" in
        healthy) echo "Server is healthy."; return 0 ;;
        exited|dead|restarting) break ;;
        *) if [ "${restarts:-0}" -lt 3 ] && migrating; then
             [ $((polls % 12)) -ne 0 ] || echo "Immich is updating the database; a large library can take a while. Do not interrupt it."
             polls=$((polls + 1)); unhealthy=0
             if [ "$POLL_SLEEP" -gt 0 ]; then sleep "$POLL_SLEEP"; fi
             continue
           fi ;;
      esac
      case "$status" in
        unhealthy) unhealthy=$((unhealthy + 1)); [ "$unhealthy" -ge 24 ] && break ;; # 2 minutes: the health check runs only every 30 s
        *) unhealthy=0 ;;
      esac
      [ "${restarts:-0}" -ge 3 ] && break
    fi
    i=$((i + 1))
    [ "$i" -lt 90 ] && [ "$POLL_SLEEP" -gt 0 ] && sleep "$POLL_SLEEP"
  done
  echo "Server did not become healthy. Last 40 log lines:" >&2
  dc logs --tail 40 "$SERVER_SVC" >&2 || true
  return 1
}

validate_snapshot() {
  local raw=${1%/} snap_dir f meta_db meta_had_ovr meta_img meta_ver cur_main
  [ -n "$raw" ] || die "snapshot path is empty"
  [ ! -L "$raw" ] || die "refusing symlink backup path: $raw"
  if [ "$(basename "$raw")" = database.dump ] && [ -f "$raw" ]; then snap_dir=$(dirname "$raw")
  else snap_dir=$raw; fi
  snap_dir=${snap_dir%/}
  [ ! -L "$snap_dir" ] || die "refusing symlink snapshot directory: $snap_dir"
  [ -d "$snap_dir" ] || die "snapshot directory not found: $snap_dir"
  for f in database.dump database.dump.sha256 snapshot.meta; do
    [ ! -L "$snap_dir/$f" ] || die "refusing symlink in snapshot: $snap_dir/$f"
    [ -f "$snap_dir/$f" ] || die "snapshot missing required file: $snap_dir/$f"
  done
  [ ! -L "$snap_dir/override.yml" ] || die "refusing symlink in snapshot: $snap_dir/override.yml"
  [ ! -L "$OVERRIDE" ] || die "refusing symlink at $OVERRIDE"
  grep -Eq '^[0-9a-f]{64} [ *]database\.dump$' "$snap_dir/database.dump.sha256" && [ "$(wc -l < "$snap_dir/database.dump.sha256")" -eq 1 ] \
    || die "invalid checksum file format: $snap_dir/database.dump.sha256"
  (cd "$snap_dir" && sha256sum -c --status database.dump.sha256) || die "checksum verification failed for $snap_dir/database.dump"
  docker exec -i "$DB_CONTAINER" pg_restore --list < "$snap_dir/database.dump" >/dev/null || die "pg_restore --list failed for $snap_dir/database.dump"
  meta_db=$(meta_value "$snap_dir/snapshot.meta" DB_NAME)
  [ -n "$meta_db" ] || die "snapshot.meta is missing DB_NAME"
  [ "$meta_db" = "$DB_NAME" ] || die "snapshot DB_NAME ($meta_db) does not match .env DB_DATABASE_NAME ($DB_NAME)"
  meta_had_ovr=$(meta_value "$snap_dir/snapshot.meta" HAD_OVERRIDE)
  [ "$meta_had_ovr" != 1 ] || [ -f "$snap_dir/override.yml" ] || die "snapshot.meta has HAD_OVERRIDE=1 but override.yml is missing"
  if [ "$meta_had_ovr" != 1 ] && [ -f "$OVERRIDE" ] && ! ours; then
    die "$(basename "$OVERRIDE") was not written by this script; refusing to remove or overwrite it"
  fi
  meta_img=$(meta_value "$snap_dir/snapshot.meta" IMAGE)
  if [ "$meta_had_ovr" != 1 ] && [ -n "$meta_img" ]; then
    cur_main=$(main_image || true)
    meta_ver=$(meta_value "$snap_dir/snapshot.meta" IMMICH_VERSION); meta_ver=${meta_ver#v}
    if [ "$cur_main" = "$meta_img" ]; then
      # A tag such as :v3 moves on to newer releases, which would upgrade the restored database
      [ "$(docker image inspect -f '{{.Id}}' "$cur_main" 2>/dev/null || true)" = "$(meta_value "$snap_dir/snapshot.meta" IMAGE_ID)" ] \
        || warn "$cur_main is no longer the image this snapshot was taken with, and may be a newer Immich that upgrades the database. To go back to the same version, set IMMICH_VERSION=v${meta_ver:-<version>} in .env first."
    elif [ -n "$meta_ver" ] && [ "$cur_main" = "${meta_img%:*}:v$meta_ver" ]; then :
    else die "main compose image ($cur_main) does not match snapshot image ($meta_img); set IMMICH_VERSION in .env to match before restoring"; fi
  fi
  VALIDATED_SNAPSHOT_DIR=$snap_dir
}

# The schemas are emptied first, as Immich's own restore does: pg_restore --clean drops only what the dump holds, and
# fails on tables that a newer Immich added. One transaction, so a failure leaves the database as it was; a dump that
# breaks off is followed by a statement that fails, because psql would commit at the end of its input.
restore_dump() {
  {
    echo 'SET client_min_messages = warning;
      DROP SCHEMA IF EXISTS rufh CASCADE;
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      GRANT ALL ON SCHEMA public TO public;'
    docker exec -i "$DB_CONTAINER" pg_restore --clean --if-exists --no-owner -f - < "$1" \
      || printf '\n\\.\nSELECT incomplete_dump;\n'
  } | docker exec -i "$DB_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 --single-transaction \
    -U "$DB_USER" -d "$DB_NAME" >/dev/null
}

restore_from_snapshot() {
  local snap_dir=$1 auto_mode=${2:-0} meta_had_ovr
  meta_had_ovr=$(meta_value "$snap_dir/snapshot.meta" HAD_OVERRIDE)
  if [ "$auto_mode" = 1 ]; then
    say "Automatic recovery: restoring snapshot $snap_dir"
    # The database was free of other clients before the snapshot, so a session that is left belongs to the server just
    # stopped: PostgreSQL notices that a client is gone only when its statement ends.
    stop_non_db_services || { psql_exec "$DB_CONTAINER" "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'" >/dev/null \
      && confirm_all_stopped; } || die "automatic recovery could not stop services; restore manually with: $0 restore --backup $snap_dir --compose-dir $DIR"
  fi
  say "Restoring database from $snap_dir/database.dump"
  restore_dump "$snap_dir/database.dump" \
    || die "could not restore $snap_dir/database.dump; the database is unchanged and the services are stopped"
  if [ "$meta_had_ovr" = 1 ]; then
    [ ! -L "$OVERRIDE" ] || die "refusing symlink at $OVERRIDE"
    cp "$snap_dir/override.yml" "$OVERRIDE" || die "failed to restore $OVERRIDE"
  elif ours; then
    rm -f "$OVERRIDE" || die "failed to remove $OVERRIDE"
  fi
  say "Starting services"
  dc up -d || die "docker compose up -d failed after restore"
  wait_healthy || die "server did not become healthy after restore from $snap_dir"
  clear_in_progress
}

in_media() {
  local upload_loc=$1 mode=$2 script=$3; shift 3
  local caps=()
  [ "$mode" = :ro ] || caps+=(--cap-add DAC_OVERRIDE)
  docker run --rm --network none --read-only --cap-drop ALL "${caps[@]}" --security-opt no-new-privileges -v "$upload_loc:/media$mode" --entrypoint sh "$(docker inspect -f '{{.Config.Image}}' "$DB_CONTAINER")" -c "$script" _ "$@"
}

list_partial_files() {
  local upload_loc=${1%/} f sz rel out rc=0
  if [ "${upload_loc#/}" != "$upload_loc" ] && [ -d "$upload_loc" ] && [ -r "$upload_loc" ] && [ -x "$upload_loc" ]; then
    [ ! -L "$upload_loc/rufh-partial" ] || die "refusing symlink at $upload_loc/rufh-partial"
    if [ ! -e "$upload_loc/rufh-partial" ]; then return 0
    elif [ -d "$upload_loc/rufh-partial" ] && [ -r "$upload_loc/rufh-partial" ] \
      && [ -z "$(find "$upload_loc/rufh-partial" ! -readable 2>/dev/null)" ] \
      && out=$(find "$upload_loc/rufh-partial" -type f 2>/dev/null | sort); then
      while IFS= read -r f; do
        [ -n "$f" ] || continue
        sz=$(wc -c < "$f" | tr -d '[:space:]'); rel=${f#"$upload_loc"/}
        printf '%s\t%s\n' "$sz" "$rel"
      done <<< "$out"
      return 0
    fi
  fi
  if [ -n "$DB_CONTAINER" ]; then
    out=$(in_media "$upload_loc" :ro '[ ! -L /media/rufh-partial ] || exit 2
      [ -d /media/rufh-partial ] || exit 0
      find /media/rufh-partial -type f | sort | while IFS= read -r f; do
        printf "%s\t%s\n" "$(wc -c < "$f" | tr -d " ")" "${f#/media/}"
      done' 2>/dev/null) || rc=$?
    [ "$rc" -ne 2 ] || die "refusing symlink at $upload_loc/rufh-partial"
    [ -n "$out" ] && printf '%s\n' "$out"
  fi
  return 0
}

summarize_partials() {
  local upload_loc=$1 count=0 total=0 sz rel partials=''
  partials=$(list_partial_files "$upload_loc") || return 1
  while IFS=$'\t' read -r sz rel; do
    [ -n "$rel" ] || continue
    count=$((count + 1)); total=$((total + sz))
  done <<< "$partials"
  printf '%s %s' "$count" "$total"
}

check_no_rufh_residue() {
  local legacy="'1792998482788-AddAssetUploadTable','1793045122648-AddAssetUploadVisibility','1794048433474-AddAssetUploadSharedLink','1794700000000-AddAssetUploadMetadata'" left
  left=$(psql_exec "$DB_CONTAINER" "SELECT (to_regnamespace('rufh') IS NOT NULL)::int
    + (SELECT count(*) FROM public.kysely_migrations WHERE name IN ($legacy))
    + (EXISTS (SELECT 1 FROM public.system_metadata WHERE key = 'system-config'
        AND (value #> '{backup,upload}' IS NOT NULL OR value #> '{nightlyTasks,removeStaleUploads}' IS NOT NULL
          OR value #> '{newVersionCheck,rufhEnabled}' IS NOT NULL))
      OR EXISTS (SELECT 1 FROM public.system_metadata WHERE key = 'rufh-release-check-state'))::int") || return 1
  [ "$left" = 0 ]
}

apply_install_and_verify() {
  local running_id
  [ ! -L "$OVERRIDE" ] || return 1
  say "Writing $(basename "$OVERRIDE") for $TARGET_IMAGE"
  printf '%s points %s at the RUFH fork. Run rufh-setup.sh downgrade to go back.\nservices:\n  %s:\n    image: %s\n' \
    "$MARKER" "$SERVER_SVC" "$SERVER_SVC" "$TARGET_IMAGE" > "$OVERRIDE" || return 1
  if [ "$(configured_image)" != "$TARGET_IMAGE" ]; then
    echo "Compose did not pick up $(basename "$OVERRIDE") (got: $(configured_image))" >&2; return 1
  fi
  say "Starting services"
  dc up -d || return 1
  wait_healthy || return 1
  running_id=$(docker inspect --format '{{.Image}}' "$(server_container)" 2>/dev/null || true)
  [ "$running_id" = "$TARGET_IMAGE_ID" ] || { echo "Running container image ID ($running_id) != expected ($TARGET_IMAGE_ID)" >&2; return 1; }
}

apply_downgrade_and_verify() {
  local upload_loc=$1 media_loc=$2 start_ts
  say "Stripping RUFH database objects (leaving partial files on disk)"
  "$HERE/revert-to-immich.sh" --yes --keep-files --env-file "$ENV_FILE" \
    --db-container "$DB_CONTAINER" --upload-location "$upload_loc" --media-location "$media_loc" || return 1
  check_no_rufh_residue || { echo "Database still contains RUFH objects after revert." >&2; return 1; }
  if ours; then mv "$OVERRIDE" "$OVERRIDE.rufh-disabled-$(date -u +%Y%m%dT%H%M%SZ)" || return 1; fi
  start_ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  say "Starting standard Immich"
  dc up -d || return 1
  wait_healthy || return 1
  ! refused_by_immich "$start_ts" || { echo "Standard Immich reported a migration or downgrade refusal in logs." >&2; return 1; }
}

cmd_status() {
  local image digest srv srv_id srv_ver health rufh_schema upload_count mount upload_loc pcount pbytes latest
  image=$(configured_image || true); digest=$(image_digest "$image")
  printf 'Compose dir:      %s\nConfigured image: %s\nImage digest:     %s\n' "$DIR" "${image:-<unknown>}" "${digest:-<none>}"
  ours && echo "Override:         $(basename "$OVERRIDE") (managed by rufh-setup)"

  srv=$(container "$SERVER_SVC" || true)
  if [ -n "$srv" ]; then
    srv_id=$(docker inspect -f '{{.Image}}' "$srv" 2>/dev/null || true)
    health=$(docker inspect -f '{{if ne .State.Status "running"}}{{.State.Status}}{{else if .State.Health}}{{.State.Health.Status}}{{else}}running{{end}}' "$srv" 2>/dev/null || true)
    srv_ver=$(running_server_version "$srv" 2>/dev/null || true)
    printf 'Server container: %s (health: %s)\nServer image ID:  %s\nImmich version:   %s\n' \
      "$srv" "${health:-unknown}" "${srv_id:-unknown}" "${srv_ver:-unknown}"
  else echo "Server container: not running"; fi

  DB_CONTAINER=$(container "$DB_SVC" || true)
  if [ -n "$DB_CONTAINER" ] && psql_exec "$DB_CONTAINER" 'SELECT 1' >/dev/null 2>&1; then
    rufh_schema=$(psql_exec "$DB_CONTAINER" "SELECT to_regnamespace('rufh') IS NOT NULL" 2>/dev/null || echo false)
    if [ "$rufh_schema" = t ]; then
      upload_count=$(psql_exec "$DB_CONTAINER" "SELECT count(*) FROM rufh.asset_upload" 2>/dev/null || echo unknown)
      echo "RUFH schema:      present (rufh.asset_upload rows: $upload_count)"
    else echo "RUFH schema:      absent"; fi
  else echo "RUFH schema:      unknown (database not reachable)"; fi

  mount=$(media_mount || true)
  if [ -n "$mount" ]; then
    upload_loc=${mount%%|*}
    read -r pcount pbytes <<< "$(summarize_partials "$upload_loc")"
    echo "Partial files:    $upload_loc/rufh-partial ($pcount file(s), $(fmt_bytes "$pbytes"))"
  else echo "Partial files:    unknown (media mount not found)"; fi

  if [ -L "$BACKUPS_DIR" ]; then warn "backup directory is a symlink: $BACKUPS_DIR"
  elif [ -d "$BACKUPS_DIR" ]; then
    latest=$(find "$BACKUPS_DIR" -maxdepth 1 -mindepth 1 -type d -name 'snapshot-*' 2>/dev/null | awk -F- '{print $NF "\t" $0}' | LC_ALL=C sort | tail -1 | cut -f2-)
    echo "Latest snapshot:  ${latest:-none}"
  else echo "Latest snapshot:  none"; fi
  check_in_progress
}

cmd_backup() {
  acquire_lock; check_db_ready; check_disk_space
  local srv; srv=$(container "$SERVER_SVC" || true)
  [ -n "$srv" ] && RUNNING_VERSION=$(running_server_version "$srv" 2>/dev/null || true)
  plan "$(stop_text)" "$(snapshot_text) Then start the services again and wait until the server is healthy." \
    ${KEEP:+"$(keep_text)"}
  step; stop_services backup
  step; take_snapshot backup
  UNCHANGED=0
  say "Restarting services"
  dc up -d || die "docker compose up -d failed after snapshot ($SNAPSHOT_DIR)"
  wait_healthy || die "server did not become healthy after snapshot ($SNAPSHOT_DIR)"
  clear_in_progress
  say "Backup complete: $SNAPSHOT_DIR"
  [ -z "$KEEP" ] || step
  finish_snapshots
}

check_override_is_read() {
  local name files
  for name in compose.override.yml compose.override.yaml docker-compose.override.yml docker-compose.override.yaml; do
    [ "$DIR/$name" = "$OVERRIDE" ] || [ ! -e "$DIR/$name" ] \
      || die "$name exists, and Compose reads only one override file: move its settings into $(basename "$MAIN") first"
  done
  files=${COMPOSE_FILE:-$(env_value COMPOSE_FILE)}
  [ -z "$files" ] || [[ "$files" == *"$(basename "$OVERRIDE")"* ]] || {
    [ -f "$OVERRIDE" ] && die "COMPOSE_FILE is set to $files, so Compose would not read $(basename "$OVERRIDE"): add it to COMPOSE_FILE"
    die "COMPOSE_FILE is set to $files, so Compose would not read $(basename "$OVERRIDE"), which the install writes: unset COMPOSE_FILE (in the shell and in .env) for the install, then add $(basename "$OVERRIDE") to it"
  }
}

cmd_install() {
  acquire_lock
  [ ! -f "$OVERRIDE" ] || ours || die "$(basename "$OVERRIDE") already exists and was not written by this script"
  check_override_is_read
  resolve_target_image
  check_db_ready
  check_disk_space

  local srv base current get='' check
  srv=$(container "$SERVER_SVC" || true)
  if [ -n "$srv" ]; then current=$(running_server_version "$srv" 2>/dev/null || true)
  else current=$(db_latest_version 2>/dev/null || true); fi
  [ -n "$current" ] || die "could not determine running Immich version"
  RUNNING_VERSION=$current

  if [ -z "$TARGET_IMAGE" ]; then
    if gh_verifies; then check="check it with GitHub CLI"
    else check="use it unverified (checking it needs GitHub CLI 2.81 or newer, signed in)"; fi
    get="Download the digest file of $TAG from GitHub and $check, then download the server image it names unless it is here already. Nothing is stopped yet."
  elif ! has_repo_digest "$TARGET_IMAGE"; then
    get="Download the server image $TARGET_IMAGE. Nothing is stopped yet."
  fi
  plan ${get:+"$get"} "$(stop_text)" "$(snapshot_text)" \
    "Point $SERVER_SVC at the RUFH image in $(basename "$OVERRIDE"), start the services and wait until the server is healthy. If it does not become healthy, the snapshot is restored and the previous server started again." \
    ${KEEP:+"$(keep_text)"}
  if [ -n "$get" ]; then
    step
    [ -n "$TARGET_IMAGE" ] || fetch_target_image
  fi
  pull_and_verify_target_image

  base=$(image_version "$TARGET_IMAGE")
  [ -n "$base" ] || die "could not determine the Immich version of $TARGET_IMAGE"
  echo "Running Immich: $current. Target fork base: $base."
  version_gt "$current" "$base" && die "running Immich $current is newer than fork base $base; refusing to downgrade database"
  if version_gt "$base" "$current" && ! ours; then
    warn "Immich $current is older than $base, the only version RUFH supports installing on. Upgrade standard Immich to $base first. Going on upgrades the database, which only a snapshot undoes."
    confirm_upgrade "Install over the unsupported Immich $current anyway?"
  fi
  check_dependencies "$base"

  step; stop_services install
  step; take_snapshot install
  step; UNCHANGED=0
  if ! apply_install_and_verify; then
    echo "Install failed after snapshot; initiating automatic recovery..." >&2
    restore_from_snapshot "$SNAPSHOT_DIR" 1
    die "install failed; automatic recovery from $SNAPSHOT_DIR completed and previous server is running"
  fi
  clear_in_progress
  say "Installed $TARGET_IMAGE. Snapshot saved at $SNAPSHOT_DIR."
  [ -z "$KEEP" ] || step
  finish_snapshots
}

cmd_downgrade() {
  acquire_lock
  [ -x "$HERE/revert-to-immich.sh" ] || die "revert-to-immich.sh must be next to this script, and executable"
  local image stock base fork_ver stock_ver mount upload_loc media_loc pcount pbytes aside=''
  image=$(configured_image || true)
  if ours; then stock=$(main_image || true)
  elif [ -f "$OVERRIDE" ]; then die "$(basename "$OVERRIDE") already exists and was not written by this script"
  elif [[ "$image" == *rufh* ]]; then die "server image ($image) is set in $(basename "$MAIN"), not by this script; set it to standard Immich first"
  else stock=$image; fi
  [ -n "$stock" ] || die "server service $SERVER_SVC has no image in $(basename "$MAIN")"
  [[ "$stock" != *rufh* ]] || die "standard image in $(basename "$MAIN") is still a fork image ($stock)"

  check_db_ready; check_disk_space

  base=$(db_latest_version) || die "could not read version_history from database"
  if ours && docker image inspect "$image" >/dev/null 2>&1; then
    fork_ver=$(image_version "$image" 2>/dev/null || true)
    if [ -n "$fork_ver" ] && { [ -z "$base" ] || version_gt "$fork_ver" "$base"; }; then base=$fork_ver; fi
  fi
  RUNNING_VERSION=$base

  mount=$(media_mount || true)
  [ -n "$mount" ] || die "could not find the server's media mount in Compose configuration"
  upload_loc=${mount%%|*}; media_loc=${mount#*|}

  ours && aside=" Set $(basename "$OVERRIDE") aside as $(basename "$OVERRIDE").rufh-disabled-<time>, then"
  plan "Download the standard Immich image $stock, named in $(basename "$MAIN"), to read its version. Nothing is stopped yet." \
    "$(stop_text)" "$(snapshot_text)" \
    "Remove the fork from the database with revert-to-immich.sh: the rufh schema, the fork's settings, and the storage that unfinished uploads reserved. Their partial files stay in rufh-partial.${aside:- Then} start standard Immich and wait until it is healthy. If it does not become healthy, the snapshot is restored and the RUFH server started again." \
    ${KEEP:+"$(keep_text)"}
  step
  say "Checking stock image $stock"
  docker pull "$stock" >/dev/null 2>&1 || docker image inspect "$stock" >/dev/null 2>&1 || die "could not fetch $stock"
  ! is_fork_image "$stock" || die "standard image in $(basename "$MAIN") is still a fork image ($stock)"
  stock_ver=$(image_version "$stock")
  [ -n "$stock_ver" ] || die "could not read Immich version of stock image $stock"
  if [ -n "$base" ] && version_gt "$base" "$stock_ver"; then
    die "stock image $stock is Immich $stock_ver, older than database/fork base $base; update IMMICH_VERSION in .env first"
  fi

  if [ -n "$base" ] && version_gt "$stock_ver" "$base"; then
    warn "$stock is Immich $stock_ver, newer than your $base: this also upgrades the database, which only a snapshot undoes. To stay on $base, set IMMICH_VERSION=v${base#v} in .env first."
    confirm_upgrade "Upgrade the database to Immich $stock_ver? This cannot be undone except by restoring a snapshot."
  fi

  step; stop_services downgrade
  step; take_snapshot downgrade
  step; UNCHANGED=0
  if ! apply_downgrade_and_verify "$upload_loc" "$media_loc"; then
    echo "Downgrade failed after snapshot; initiating automatic recovery..." >&2
    restore_from_snapshot "$SNAPSHOT_DIR" 1
    die "downgrade failed; automatic recovery from $SNAPSHOT_DIR completed and previous server is running"
  fi
  clear_in_progress

  read -r pcount pbytes <<< "$(summarize_partials "$upload_loc")"
  say "Downgrade complete. Standard Immich ($stock) is running."
  printf 'Partial upload files were left in place (standard/legacy Immich cannot resume them):\n  Path:  %s/rufh-partial\n  Files: %s (%s)\nTo remove unowned partial files, run:\n  %s purge-partials --compose-dir "%s"\n' \
    "$upload_loc" "$pcount" "$(fmt_bytes "$pbytes")" "$0" "$DIR"
  [ -z "$KEEP" ] || step
  finish_snapshots
}

cmd_restore() {
  acquire_lock
  [ -n "$BACKUP_PATH" ] || die "restore requires --backup PATH"
  check_db_ready; check_disk_space
  validate_snapshot "$BACKUP_PATH"
  local snap_dir=$VALIDATED_SNAPSHOT_DIR meta_img meta_dir
  meta_img=$(meta_value "$snap_dir/snapshot.meta" IMAGE)
  meta_dir=$(meta_value "$snap_dir/snapshot.meta" DIRECTION)
  plan "$(stop_text)" "Copy the current database into a new snapshot in $BACKUPS_DIR and check the copy, so what the restore replaces is kept." \
    "Restore the database from $snap_dir (taken $(meta_value "$snap_dir/snapshot.meta" TIMESTAMP) before $meta_dir, image $meta_img): everything added since then is lost. Put back the Compose override it was taken with, start the services and wait until the server is healthy."
  step; stop_services restore
  step; take_snapshot pre-restore
  step; UNCHANGED=0
  restore_from_snapshot "$snap_dir" 0
  say "Restore complete from $snap_dir."
}

cmd_purge_partials() {
  acquire_lock; check_db_ready
  local mount upload_loc media_loc owned active_rufh partials sz rel cpath unowned=() total=0 skipped=0 host_ok=0
  mount=$(media_mount || true)
  [ -n "$mount" ] || die "could not find the server's media mount in Compose configuration"
  upload_loc=${mount%%|*}; upload_loc=${upload_loc%/}; media_loc=${mount#*|}

  # Immich is running. An upload's record exists before its file, so list the files before asking the database.
  partials=$(list_partial_files "$upload_loc") || exit 1
  owned=$(psql_exec "$DB_CONTAINER" "SELECT \"originalPath\" FROM public.asset WHERE \"originalPath\" LIKE '%/rufh-partial/%'
    UNION ALL SELECT path FROM public.asset_file WHERE path LIKE '%/rufh-partial/%'") \
    || die "could not query public.asset and public.asset_file to protect completed uploads"
  if [ "$(psql_exec "$DB_CONTAINER" "SELECT to_regclass('rufh.asset_upload') IS NOT NULL" 2>/dev/null || echo f)" = t ]; then
    active_rufh=$(psql_exec "$DB_CONTAINER" "SELECT path FROM rufh.asset_upload WHERE path LIKE '%/rufh-partial/%'") \
      || die "could not query rufh.asset_upload to protect active resumable uploads"
    [ -n "$active_rufh" ] && owned="${owned:+$owned$'\n'}$active_rufh"
  fi

  while IFS=$'\t' read -r sz rel; do
    [ -n "$rel" ] || continue
    cpath="${media_loc%/}/$rel"
    if [ -n "$owned" ] && grep -qxF -- "$cpath" <<< "$owned"; then skipped=$((skipped + 1)); continue; fi
    unowned+=("$rel"); total=$((total + sz))
  done <<< "$partials"

  printf 'Partial files directory: %s/rufh-partial\nUnowned partial files:   %d (%s)\n' "$upload_loc" "${#unowned[@]}" "$(fmt_bytes "$total")"
  [ "$skipped" -gt 0 ] && echo "Protected (referenced by DB): $skipped file(s) will NOT be deleted"
  [ "${#unowned[@]}" -gt 0 ] || { echo "Nothing to delete."; return 0; }

  plan "Delete ${#unowned[@]} unowned partial file(s) ($(fmt_bytes "$total")) in $upload_loc/rufh-partial, and the folders this leaves empty."
  step
  if [ "${upload_loc#/}" != "$upload_loc" ] && [ -d "$upload_loc/rufh-partial" ]; then
    [ ! -L "$upload_loc/rufh-partial" ] || die "refusing symlink at $upload_loc/rufh-partial"
    host_ok=1
    for rel in "${unowned[@]}"; do rm -f -- "$upload_loc/$rel" 2>/dev/null || { host_ok=0; break; }; done
    if [ "$host_ok" = 1 ]; then find "$upload_loc/rufh-partial" -depth -type d -empty -delete 2>/dev/null || host_ok=0; fi
  fi
  if [ "$host_ok" = 0 ]; then
    in_media "$upload_loc" "" '[ ! -L /media/rufh-partial ] || exit 2
      for f; do rm -f -- "/media/$f"; done
      if [ -d /media/rufh-partial ]; then find /media/rufh-partial -depth -type d -empty -delete; fi' "${unowned[@]}" \
      || die "failed to delete partial files inside $upload_loc/rufh-partial"
  fi
  say "Deleted ${#unowned[@]} unowned partial file(s)."
}

show_menu() {
  [ -r /dev/tty ] || die "no TTY available; pass a subcommand (see --help)"
  local choice
  printf 'RUFH setup (%s)\n  1) status\n  2) backup / snapshot current condition\n  3) install / upgrade RUFH\n  4) downgrade / uninstall to standard Immich\n  5) purge-partials\n' "$DIR"
  read -r -p "Choose 1-5: " choice < /dev/tty
  case "$choice" in
    1) ACTION=status ;; 2) ACTION=backup ;; 3) ACTION=install ;;
    4) ACTION=downgrade ;; 5) ACTION=purge-partials ;; *) die "invalid selection" ;;
  esac
}

init_compose
[ -n "$ACTION" ] || show_menu
[ "$ACTION" = uninstall ] && ACTION=downgrade
case "$ACTION" in
  status) cmd_status ;; backup) cmd_backup ;; install) cmd_install ;;
  downgrade) cmd_downgrade ;; restore) cmd_restore ;; purge-partials) cmd_purge_partials ;;
esac
