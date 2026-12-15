#!/usr/bin/env bash
# Fast unit test suite for rufh/rufh-setup.sh using stubbed docker and curl binaries.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SETUP="$ROOT/rufh/rufh-setup.sh"
DIGEST="sha256:$(printf 'a%.0s' {1..64})"
PINNED="ghcr.io/avonwilliams/rufh-for-immich-server@$DIGEST"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

BIN="$TMP/bin"; mkdir -p "$BIN"
PASS=0 FAIL=0

cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
out=''; while [ $# -gt 0 ]; do [ "$1" != -o ] || { out=$2; shift; }; shift; done
if [ -n "$out" ]; then printf '%s\n' "${STUB_CURL_BODY:-}" > "$out"; else printf '%s\n' "${STUB_CURL_BODY:-}"; fi
EOF
chmod +x "$BIN/curl"

cat > "$BIN/gh" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = --version ]; then
  [ "${STUB_GH_VERSION:-}" ] || exit 127
  echo "gh version $STUB_GH_VERSION (test)"
  exit 0
fi
printf '%s\n' "$*" >> "${STUB_STATE:?}/gh.log"
if [ "${1:-} ${2:-}" = "auth status" ]; then [ "${STUB_GH_AUTH:-yes}" = yes ]; exit; fi
if [ "${STUB_GH_VERIFY:-ok}" = invalid ]; then echo "no attestations found for this asset" >&2; exit 1; fi
EOF
chmod +x "$BIN/gh"

cat > "$BIN/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
state=${STUB_STATE:?}
log() { printf '%s\n' "$*" >> "$state/calls.log"; }
case "${1:-}" in
  compose)
    shift; dir="$PWD"; main_only=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --project-directory) dir=$2; shift 2 ;;
        -f) main_only=1; shift 2 ;;
        *) break ;;
      esac
    done
    case "${1:-}" in
      version) echo "Docker Compose version v2.29.0" ;;
      config)
        shift
        if [ "${1:-}" = -q ]; then exit 0
        elif [ "${1:-}" = --services ]; then printf 'immich-server\nimmich-machine-learning\nredis\ndatabase\n'
        elif [ $# -gt 0 ]; then echo "config accepts 0 args" >&2; exit 1
        else
          srv_img=${STUB_STOCK_IMG:-ghcr.io/immich-app/immich-server:v2.5.6}
          if [ "$main_only" = 0 ] && [ -f "$dir/docker-compose.override.yml" ]; then
            oimg=$(awk '/image:/ {print $2; exit}' "$dir/docker-compose.override.yml")
            [ -n "$oimg" ] && srv_img=$oimg
          fi
          printf 'services:\n  immich-server:\n    image: %s\n    volumes:\n      - type: bind\n        source: %s\n        target: /data\n  immich-machine-learning:\n    image: %s\n  redis:\n    image: %s\n  database:\n    image: %s\n' \
            "$srv_img" "${STUB_MEDIA_DIR:-$dir/library}" \
            "${STUB_ML_IMG:-ghcr.io/immich-app/immich-machine-learning:v2.5.6}" \
            "${STUB_REDIS_IMG:-docker.io/valkey/valkey:8}" \
            "${STUB_PG_IMG:-ghcr.io/immich-app/postgres:14-vectorchord0.3.0}"
        fi ;;
      stop) log "compose stop $*"; touch "$state/stopped" ;;
      up)
        log "compose up $*"; rm -f "$state/stopped"
        c=$(cat "$state/up_count" 2>/dev/null || echo 0); echo $((c + 1)) > "$state/up_count" ;;
      ps)
        shift; all=0; [ "${1:-}" = -aq ] && all=1; shift
        if [ "${1:-}" = database ]; then echo "db_cid"
        elif [ "$all" = 1 ] || [ ! -f "$state/stopped" ]; then echo "srv_cid"; fi ;;
      logs) echo "stub log line" ;;
    esac ;;
  inspect)
    fmt=''; [ "${2:-}" = -f ] || [ "${2:-}" = --format ] && fmt=$3
    target=${*: -1}
    case "$fmt" in
      '{{.Name}}') [ "$target" = db_cid ] && echo "/immich_postgres" || echo "/immich_server" ;;
      *oneoff*) echo "false" ;;
      *RestartCount*)
        c=$(cat "$state/up_count" 2>/dev/null || echo 0)
        # Docker reports the old health until its next check, so the status lags behind the end of the migration
        if [ "${STUB_MIGRATING:-0}" -gt 0 ] && [ "$(cat "$state/migrating" 2>/dev/null || echo 1)" -gt -10 ]; then echo "unhealthy 0"
        elif [ "${STUB_HEALTH:-healthy}" = unhealthy_once ]; then [ "$c" -eq 1 ] && echo "unhealthy 0" || echo "healthy 0"
        else echo "${STUB_HEALTH:-healthy} 0"; fi ;;
      *State.Health*) echo "${STUB_HEALTH:-healthy}" ;;
      *Config.Image*) echo "stub-pg" ;;
      *Config.Env*) echo "IMMICH_MEDIA_LOCATION=/data" ;;
      *Mounts*) echo "/data|${STUB_MEDIA_DIR:-/tmp}" ;;
      *Image*) echo "${STUB_CONTAINER_IMG_ID:-sha256:targetid}" ;;
      *) echo "{}" ;;
    esac ;;
  image)
    shift 2; fmt=''; [ "${1:-}" = -f ] || [ "${1:-}" = --format ] && { fmt=$2; shift 2; }
    ref=${1:-}
    case "$fmt" in
      *RepoDigests*)
        [ "${STUB_BAD_DIGEST:-0}" = 1 ] && echo "ghcr.io/other@sha256:$(printf '0%.0s' {1..64})" || printf '%s\n' "${STUB_REPO_DIGEST:-$ref}" ;;
      *Id*) [[ "$ref" == *rufh* ]] && echo "sha256:targetid" || echo "sha256:stockid" ;;
      *) echo "ok" ;;
    esac ;;
  pull) log "pull $*" ;;
  run)
    log "run $*"
    img=''; cmd=''
    for a in "$@"; do [[ "$a" == *immich* || "$a" == *rufh* ]] && img=$a; done
    cmd=${*: -1}
    case "$cmd" in
      *asset-upload.controller.js*) [ "${STUB_STOCK_IS_FORK:-0}" = 1 ] || [[ "$img" == *rufh* ]] ;;
      *package.json*) [[ "$img" == *rufh* ]] && echo "${STUB_FORK_VER:-2.5.6}" || echo "${STUB_STOCK_VER:-2.5.6}" ;;
      *) exit 0 ;;
    esac ;;
  exec)
    shift; [ "${1:-}" = -i ] && shift; shift
    tool=${1:-}; shift
    case "$tool" in
      pg_dump) log "pg_dump $*"; [ "${STUB_INTERRUPT:-}" != dump ] || kill -TERM 0; [ "${STUB_PG_DUMP_FAIL:-0}" = 0 ] || exit 1; printf 'PGDMP-stub-archive\n' ;;
      pg_restore)
        log "pg_restore $*"
        if [[ " $* " == *" --list "* ]]; then grep -q '^PGDMP'
        else
          [ "${STUB_INTERRUPT:-}" != restore ] || kill -TERM 0
          cat >/dev/null; echo "RESTORED"
          [ "${STUB_PG_RESTORE_FAIL:-0}" = 0 ] || exit 1
        fi ;;
      psql)
        args=$*; sql=''; while [ $# -gt 0 ]; do [ "$1" = -c ] && { sql=$2; break; }; shift; done
        if [ -z "$sql" ]; then
          body=$(cat); [[ "$body" == *"DROP SCHEMA IF EXISTS rufh"* ]] && touch "$state/rufh_dropped"
          if [[ "$body" == *RESTORED* ]]; then
            log "restore_sql $(tr '\n' ' ' <<< "$args $body")"
            [[ "$body" != *incomplete* ]] || exit 3
            [ "${STUB_HAD_RUFH:-1}" = 0 ] || rm -f "$state/rufh_dropped" # the dump brings the schema back
          fi
          exit 0
        fi
        case "$sql" in
          "SELECT 1") echo 1 ;;
          *pg_depend*) ;;
          *"|| ' ' ||"*) [ -f "$state/rufh_dropped" ] && echo "0 false false false false" || echo "0 false true true false" ;;
          *"to_regclass('public.kysely_migrations') IS NOT NULL"*) echo t ;;
          *pg_database_size*) echo 1048576 ;;
          *pg_locks*)
            n=$(cat "$state/migrating" 2>/dev/null || echo "${STUB_MIGRATING:-0}")
            echo $((n - 1)) > "$state/migrating"
            [ "$n" -gt 0 ] && echo 1 || echo 0 ;;
          *pg_terminate_backend*) log "terminate_backends"; touch "$state/terminated" ;;
          *pg_stat_activity*)
            # a killed server's session stays until its statement ends
            if [ "${STUB_LEFTOVER_CONN:-0}" = 1 ] && [ -f "$state/up_count" ] && [ ! -f "$state/terminated" ]; then echo 1
            else echo "${STUB_DB_CONNS:-0}"; fi ;;
          *version_history*) echo "${STUB_DB_VER:-2.5.6}" ;;
          *"to_regclass('rufh.asset_upload') IS NOT NULL"*) [ -n "${STUB_ACTIVE_RUFH:-}" ] && echo t || echo f ;;
          *"FROM rufh.asset_upload"*)
            [ -n "${STUB_ACTIVE_RUFH:-}" ] && printf '%s\n' "$STUB_ACTIVE_RUFH"
            [ -z "${STUB_NEW_UPLOAD:-}" ] || echo new > "$STUB_NEW_UPLOAD" ;; # an upload starts right after this answer
          *asset_file*) printf '%s\n' "${STUB_OWNED_PATHS:-}" "${STUB_SIDECAR:-}" ;;
          *originalPath*) if [ -n "${STUB_OWNED_PATHS:-}" ]; then printf '%s\n' "$STUB_OWNED_PATHS"; fi ;;
          *kysely_migrations*system_metadata*) [ -f "$state/rufh_dropped" ] && echo 0 || echo 1 ;;
          *to_regnamespace*int*) [ "${STUB_HAD_RUFH:-1}" = 0 ] && echo 0 || { [ -f "$state/rufh_dropped" ] && echo 0 || echo 1; } ;;
          *to_regnamespace*) [ -f "$state/rufh_dropped" ] && echo f || echo t ;;
          *DROP\ SCHEMA*) log "drop_rufh_schema"; touch "$state/rufh_dropped" ;;
          *) ;;
        esac ;;
      sh) echo "${STUB_RUN_VER:-2.5.6}" ;;
    esac ;;
esac
EOF
chmod +x "$BIN/docker"

export PATH="$BIN:$PATH" RUFH_POLL_SLEEP=0 RUFH_QUIESCE_TIMEOUT=2

mkcase() {
  local d="$TMP/$1"
  mkdir -p "$d/library/rufh-partial" "$d/state"
  printf 'services:\n  immich-server:\n    image: ghcr.io/immich-app/immich-server:v2.5.6\n' > "$d/docker-compose.yml"
  printf 'DB_USERNAME=postgres\nDB_DATABASE_NAME=immich\nUPLOAD_LOCATION=%s/library\n' "$d" > "$d/.env"
  printf '%s' "$d"
}

assert_ok() { local name=$1; shift; if "$@" >"$TMP/out" 2>&1; then PASS=$((PASS+1)); echo "PASS: $name"; else FAIL=$((FAIL+1)); echo "FAIL: $name"; cat "$TMP/out"; fi; }
assert_fail() {
  local name=$1 pat=$2; shift 2
  if "$@" >"$TMP/out" 2>&1; then FAIL=$((FAIL+1)); echo "FAIL (expected failure): $name"; cat "$TMP/out"
  elif grep -Eq -- "$pat" "$TMP/out"; then PASS=$((PASS+1)); echo "PASS: $name"
  else FAIL=$((FAIL+1)); echo "FAIL (missing /$pat/): $name"; cat "$TMP/out"; fi
}

# Whether the command of the last assertion printed a text
said() { if grep -Eq "$2" "$TMP/out"; then PASS=$((PASS+1)); echo "PASS: $1"; else FAIL=$((FAIL+1)); echo "FAIL (missing /$2/): $1"; cat "$TMP/out"; fi; }
unsaid() { if grep -Eq "$2" "$TMP/out"; then FAIL=$((FAIL+1)); echo "FAIL (found /$2/): $1"; else PASS=$((PASS+1)); echo "PASS: $1"; fi; }

# 1. CLI help & unknown flag/subcommand refusal
assert_ok "1a: --help exits 0" "$SETUP" --help
assert_fail "1b: unknown flag refused" "unknown argument" "$SETUP" --bogus-flag
assert_fail "1c: unknown subcommand refused" "unknown argument" "$SETUP" bogus-cmd

# 2. Digest validation: unpinned --image refused; --digest-file/--digest/--tag accepted; RepoDigest mismatch refused
d=$(mkcase t2)
assert_fail "2a: unpinned --image refused" "digest-pinned" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" install --yes --compose-dir "$d" --image "ghcr.io/avonwilliams/rufh-for-immich-server:rufh-v34"
printf '%s\n' "$DIGEST" > "$d/rufh.digest"
assert_ok "2b: --digest-file accepted" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" install --yes --compose-dir "$d" --digest-file "$d/rufh.digest"
assert_ok "2c: --digest accepted" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
assert_ok "2d: --tag downloads digest via curl" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_CURL_BODY="$PINNED" "$SETUP" install --yes --compose-dir "$d" --tag rufh-v34
assert_ok "2d1: missing gh warns and permits tag install" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_CURL_BODY="$PINNED" "$SETUP" install --yes --compose-dir "$d" --tag rufh-v34
said "2d1: unverified warning explains manual verification" "unverified.*Optional step"
assert_ok "2d2: gh verifies the downloaded digest asset" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_CURL_BODY="$PINNED" STUB_GH_VERSION=2.81.0 "$SETUP" install --yes --compose-dir "$d" --tag rufh-v34
assert_fail "2d3: a failed check stops the install" "could not verify" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_CURL_BODY="$PINNED" STUB_GH_VERSION=2.81.0 STUB_GH_VERIFY=invalid "$SETUP" install --yes --compose-dir "$d" --tag rufh-v34
assert_ok "2d4: gh not signed in warns and continues" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_CURL_BODY="$PINNED" STUB_GH_VERSION=2.81.0 STUB_GH_AUTH=no "$SETUP" install --yes --compose-dir "$d" --tag rufh-v34
said "2d5: and says the file is unverified" "unverified"
assert_ok "2d6: gh older than 2.81 is not used" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_CURL_BODY="$PINNED" STUB_GH_VERSION=2.80.9 STUB_GH_VERIFY=invalid "$SETUP" install --yes --compose-dir "$d" --tag rufh-v34
assert_fail "2e: RepoDigest mismatch refused" "RepoDigests" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_BAD_DIGEST=1 "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
assert_ok "2f: tag+digest ref normalized in RepoDigests" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_REPO_DIGEST="$PINNED" "$SETUP" install --yes --compose-dir "$d" --image "ghcr.io/avonwilliams/rufh-for-immich-server:rufh-v34@$DIGEST"
d2r=$(mkcase t2repo)
assert_fail "2i: --tag refuses a digest file that names another repository" "another image" env STUB_STATE="$d2r/state" STUB_MEDIA_DIR="$d2r/library" STUB_CURL_BODY="ghcr.io/someone/rufh-for-immich-server@$DIGEST" "$SETUP" install --yes --compose-dir "$d2r" --tag rufh-v34
assert_ok "2j: that image was neither pulled nor started" bash -c '! grep -Eq "^(pull|run|compose)" "'"$d2r/state/calls.log"'" 2>/dev/null'
d2o=$(mkcase t2ovr); echo "services: {}" > "$d2o/docker-compose.override.yml"
assert_fail "2g: non-rufh override refused" "not written by this script" env STUB_STATE="$d2o/state" STUB_MEDIA_DIR="$d2o/library" "$SETUP" install --yes --compose-dir "$d2o" --digest "$DIGEST"
for f in docker-compose.override.yaml compose.override.yml; do
  d2n=$(mkcase "t2$f"); echo "services: {}" > "$d2n/$f"
  assert_fail "2h: $f refused, as Compose reads one override only" "$f" env STUB_STATE="$d2n/state" STUB_MEDIA_DIR="$d2n/library" "$SETUP" install --yes --compose-dir "$d2n" --digest "$DIGEST"
done
d2c=$(mkcase t2file); echo 'COMPOSE_FILE=docker-compose.yml:gpu.yml' >> "$d2c/.env"
assert_fail "2i: COMPOSE_FILE without the override refused" "unset COMPOSE_FILE .*for the install" env STUB_STATE="$d2c/state" STUB_MEDIA_DIR="$d2c/library" "$SETUP" install --yes --compose-dir "$d2c" --digest "$DIGEST"
assert_ok "2j: nothing stopped by these refusals" bash -c '! grep -qs "compose stop" "'"$d2n/state/calls.log"'" "'"$d2c/state/calls.log"'"'

# 3. Version guards: install running > fork base refused; downgrade stock < base refused
d=$(mkcase t3)
assert_fail "3a: install refuses running > fork base" "newer than fork base" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_RUN_VER=2.6.0 STUB_FORK_VER=2.5.6 "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
assert_fail "3b: downgrade refuses stock < base" "older than database/fork base" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_DB_VER=2.6.0 STUB_STOCK_VER=2.5.6 "$SETUP" downgrade --yes --compose-dir "$d"
assert_fail "3c: --yes refuses an install over an older Immich without opt-in" "--allow-upgrade" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_RUN_VER=2.4.0 STUB_FORK_VER=2.5.6 "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
assert_ok "3c1: install over an older Immich with --allow-upgrade" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_RUN_VER=2.4.0 STUB_FORK_VER=2.5.6 "$SETUP" install --yes --allow-upgrade --compose-dir "$d" --digest "$DIGEST"
said "3d: warns that it is not supported" "WARN: Immich 2.4.0 is older than 2.5.6"
assert_ok "3e: downgrade to a newer standard Immich" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_STOCK_VER=2.6.0 "$SETUP" downgrade --yes --allow-upgrade --compose-dir "$d"
said "3f: warns that it upgrades the database" "WARN: .*2.6.0.*IMMICH_VERSION=v2.5.6"
assert_fail "3f1: --yes refuses a newer stock database upgrade without opt-in" "--allow-upgrade" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_STOCK_VER=2.6.0 "$SETUP" downgrade --yes --compose-dir "$d"
assert_ok "3f2: --allow-upgrade permits a newer stock database upgrade" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_STOCK_VER=2.6.0 "$SETUP" downgrade --yes --allow-upgrade --compose-dir "$d"
d3n=$(mkcase t3noscript); cp "$SETUP" "$d3n/"
assert_fail "3g: downgrade needs the revert script before it stops anything" "revert-to-immich.sh" env STUB_STATE="$d3n/state" STUB_MEDIA_DIR="$d3n/library" "$d3n/rufh-setup.sh" downgrade --yes --compose-dir "$d3n"
assert_ok "3h: nothing stopped" bash -c '! grep -qs "compose stop" "'"$d3n/state/calls.log"'"'

# 4. Dependency guard: PG <14 refused; PG 15/16/17 warns and succeeds; unknown warns
d=$(mkcase t4)
assert_fail "4a: PG <14 refused" "PostgreSQL 13.*unsupported" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_PG_IMG="postgres:13" "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
assert_ok "4b: PG 16 warns and succeeds" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_PG_IMG="postgres:16-alpine" "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
grep -q "WARN: PostgreSQL 16" "$TMP/out" && PASS=$((PASS+1)) && echo "PASS: 4b warning emitted" || { FAIL=$((FAIL+1)); echo "FAIL: 4b missing PG16 warn"; }
assert_ok "4c: unknown PG warns and succeeds" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_PG_IMG="postgres:latest" "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
grep -q "WARN: could not determine PostgreSQL major" "$TMP/out" && PASS=$((PASS+1)) && echo "PASS: 4c unknown PG warning emitted" || { FAIL=$((FAIL+1)); echo "FAIL: 4c missing unknown warn"; }
assert_fail "4d: Redis <6 refused" "Redis 5.*unsupported" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_REDIS_IMG="redis:5-alpine" "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"

# 5. Backup permissions (0700/0600) & symlink refusal on rufh-backups
d=$(mkcase t5)
assert_ok "5a: backup creates snapshot" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" backup --yes --compose-dir "$d"
snap=$(find "$d/rufh-backups" -maxdepth 1 -type d -name 'snapshot-backup-*' | head -1)
assert_ok "5b: permissions 0700/0600" bash -c '[ "$(stat -c %a "'"$d/rufh-backups"'")" = 700 ] && [ "$(stat -c %a "'"$snap"'")" = 700 ] && [ "$(stat -c %a "'"$snap/database.dump"'")" = 600 ] && [ "$(stat -c %a "'"$snap/snapshot.meta"'")" = 600 ]'
d5s=$(mkcase t5sym); ln -s /tmp "$d5s/rufh-backups"
assert_fail "5c: symlink rufh-backups refused" "refusing symlink" env STUB_STATE="$d5s/state" STUB_MEDIA_DIR="$d5s/library" "$SETUP" backup --yes --compose-dir "$d5s"
assert_ok "5d: compose stop precedes pg_dump" awk '/^compose stop/{s=NR} /^pg_dump/{d=NR} END{exit !(s>0 && d>s)}' "$d/state/calls.log"
d5q=$(mkcase t5quiesce)
assert_fail "5e: active DB connections refuse snapshot with clear message" "aborted before taking a snapshot.*external database clients" env STUB_STATE="$d5q/state" STUB_MEDIA_DIR="$d5q/library" STUB_DB_CONNS=2 "$SETUP" backup --yes --compose-dir "$d5q"
assert_ok "5f: quiesce abort restarted services and cleared .in-progress" bash -c 'grep -q "^compose up" "'"$d5q/state/calls.log"'" && [ ! -e "'"$d5q/rufh-backups/.in-progress"'" ] && [ -z "$(find "'"$d5q/rufh-backups"'" -maxdepth 1 -name "snapshot-*")" ]'

# 6. flock lock contention refused
d=$(mkcase t6); mkdir -m 0700 "$d/rufh-backups"; : > "$d/rufh-backups/.rufh-setup.lock"
assert_fail "6: flock contention refused" "already running" flock "$d/rufh-backups/.rufh-setup.lock" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" backup --yes --compose-dir "$d"

# 7. restore rejects corrupt .sha256 and mismatched DB_NAME, accepts valid dump path
d=$(mkcase t7)
env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" backup --yes --compose-dir "$d" >/dev/null 2>&1
snap=$(find "$d/rufh-backups" -maxdepth 1 -type d -name 'snapshot-backup-*' | head -1)
cp -a "$snap" "$d/snap-bad-hash"; printf 'corrupt' >> "$d/snap-bad-hash/database.dump"
assert_fail "7a: restore rejects corrupt sha256" "checksum verification failed" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" restore --yes --compose-dir "$d" --backup "$d/snap-bad-hash"
cp -a "$snap" "$d/snap-bad-db"; sed -i 's/^DB_NAME=.*/DB_NAME=otherdb/' "$d/snap-bad-db/snapshot.meta"
assert_fail "7b: restore rejects mismatched DB_NAME" "does not match" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" restore --yes --compose-dir "$d" --backup "$d/snap-bad-db"
assert_ok "7c: restore accepts database.dump path" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" restore --yes --compose-dir "$d" --backup "$snap/database.dump"
said "7f: restore says what is lost" "added since then is lost"
assert_ok "7f: and first saves the current database" compgen -G "$d/rufh-backups/snapshot-pre-restore-*"
sed -i 's/^IMAGE_ID=.*/IMAGE_ID=sha256:before/; s/^IMMICH_VERSION=.*/IMMICH_VERSION=2.4.0/' "$snap/snapshot.meta"
assert_ok "7g: restore when the image tag has moved on" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" restore --yes --compose-dir "$d" --backup "$snap"
said "7h: names the version to go back to" "IMMICH_VERSION=v2.4.0"
assert_ok "7i: that version is then accepted" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_STOCK_IMG="ghcr.io/immich-app/immich-server:v2.4.0" STUB_STOCK_VER=2.4.0 "$SETUP" restore --yes --compose-dir "$d" --backup "$snap"
unsaid "7j: without a warning" "IMMICH_VERSION="
ln -s "$snap" "$d/sym-snap"
assert_fail "7d: restore refuses symlink backup (with slash)" "refusing symlink" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" restore --yes --compose-dir "$d" --backup "$d/sym-snap/"
assert_fail "7e: restore refuses mismatched stock image" "does not match snapshot image" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_STOCK_IMG="ghcr.io/immich-app/immich-server:v2.6.0" "$SETUP" restore --yes --compose-dir "$d" --backup "$snap"

# 8. install & downgrade health failures trigger automatic pg_restore + override rollback
d=$(mkcase t8)
assert_fail "8a: install health failure rolls back" "automatic recovery" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_HAD_RUFH=0 STUB_HEALTH=unhealthy_once "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
assert_ok "8b: both schemas emptied before the restore, in one transaction, and override removed" bash -c 'grep "^restore_sql" "'"$d/state/calls.log"'" | grep -q -- "--single-transaction.*DROP SCHEMA IF EXISTS rufh CASCADE.*DROP SCHEMA public CASCADE.*RESTORED" && [ ! -e "'"$d/docker-compose.override.yml"'" ] && [ ! -e "'"$d/rufh-backups/.in-progress"'" ]'
d8d=$(mkcase t8down)
printf '# rufh-setup: test\nservices:\n  immich-server:\n    image: %s\n' "$PINNED" > "$d8d/docker-compose.override.yml"
assert_fail "8c: downgrade health failure rolls back" "automatic recovery" env STUB_STATE="$d8d/state" STUB_MEDIA_DIR="$d8d/library" STUB_HEALTH=unhealthy_once "$SETUP" downgrade --yes --compose-dir "$d8d"
assert_ok "8d: downgrade rollback restored override" grep -q "$PINNED" "$d8d/docker-compose.override.yml"
d8p=$(mkcase t8partial)
env STUB_STATE="$d8p/state" STUB_MEDIA_DIR="$d8p/library" "$SETUP" backup --yes --compose-dir "$d8p" >/dev/null 2>&1
snap=$(find "$d8p/rufh-backups" -maxdepth 1 -type d -name 'snapshot-backup-*' | head -1)
assert_fail "8e: a dump that cannot be read to its end is not committed" "unchanged" env STUB_STATE="$d8p/state" STUB_MEDIA_DIR="$d8p/library" STUB_PG_RESTORE_FAIL=1 "$SETUP" restore --yes --compose-dir "$d8p" --backup "$snap"
d8m=$(mkcase t8migrating)
assert_ok "8f: a server that is still migrating is waited for, past the time limit" env STUB_STATE="$d8m/state" STUB_MEDIA_DIR="$d8m/library" STUB_MIGRATING=100 "$SETUP" install --yes --compose-dir "$d8m" --digest "$DIGEST"
d8l=$(mkcase t8leftover)
assert_fail "8g: recovery ends the session a killed server left behind" "completed and previous server is running" env STUB_STATE="$d8l/state" STUB_MEDIA_DIR="$d8l/library" STUB_HEALTH=unhealthy_once STUB_LEFTOVER_CONN=1 "$SETUP" install --yes --compose-dir "$d8l" --digest "$DIGEST"
d8c=$(mkcase t8client)
assert_fail "8h: a user's own database client is never disconnected" "Close any external database clients" env STUB_STATE="$d8c/state" STUB_MEDIA_DIR="$d8c/library" STUB_DB_CONNS=1 "$SETUP" install --yes --compose-dir "$d8c" --digest "$DIGEST"
assert_ok "8i: no session ended before the snapshot" bash -c '! grep -qs terminate_backends "'"$d8c/state/calls.log"'"'
restarted() { grep -q "^compose up" "$1/state/calls.log" && [ ! -e "$1/rufh-backups/.in-progress" ] && [ -z "$(find "$1/rufh-backups" -maxdepth 1 -name '*snapshot-*')" ]; }
d8i=$(mkcase t8interrupt)
assert_fail "8j: interrupted before the snapshot is done" "restarting" env STUB_STATE="$d8i/state" STUB_MEDIA_DIR="$d8i/library" STUB_INTERRUPT=dump setsid -w "$SETUP" install --yes --compose-dir "$d8i" --digest "$DIGEST"
assert_ok "8k: services are started again" restarted "$d8i"
assert_fail "8l: interrupted during a restore says how to carry on" "Interrupted.*docker compose up -d" env STUB_STATE="$d8p/state" STUB_MEDIA_DIR="$d8p/library" STUB_INTERRUPT=restore setsid -w "$SETUP" restore --yes --compose-dir "$d8p" --backup "$snap"
d8f=$(mkcase t8dumpfail)
assert_fail "8m: a failed dump" "pg_dump failed" env STUB_STATE="$d8f/state" STUB_MEDIA_DIR="$d8f/library" STUB_PG_DUMP_FAIL=1 "$SETUP" backup --yes --compose-dir "$d8f" --keep 7
assert_ok "8n: does not leave Immich stopped" restarted "$d8f"

# 9. downgrade keeps rufh-partial files, prints count/size and exact purge-partials command
d=$(mkcase t9)
printf '# rufh-setup: test\nservices:\n  immich-server:\n    image: %s\n' "$PINNED" > "$d/docker-compose.override.yml"
printf 'hello-partial' > "$d/library/rufh-partial/u1.part"
assert_ok "9a: downgrade succeeds and reports partials" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" downgrade --yes --compose-dir "$d"
cp "$TMP/out" "$d/downgrade.out"
assert_ok "9b: partial kept & purge-partials printed" bash -c '[ -f "'"$d/library/rufh-partial/u1.part"'" ] && grep -q "Files: 1 (13 B)" "'"$d/downgrade.out"'" && grep -q "purge-partials --compose-dir \"'"$d"'\"" "'"$d/downgrade.out"'"'

# 10. purge-partials deletes only unowned partial files (and status smoke check)
d=$(mkcase t10)
mkdir -p "$d/library/rufh-partial/sub"
printf 'owned' > "$d/library/rufh-partial/keep.part"
printf 'active' > "$d/library/rufh-partial/active.part"
printf 'sidecar' > "$d/library/rufh-partial/keep.part.xmp"
printf 'orphan' > "$d/library/rufh-partial/sub/drop.part"
assert_ok "10a: purge-partials runs" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_OWNED_PATHS="/data/rufh-partial/keep.part" STUB_SIDECAR="/data/rufh-partial/keep.part.xmp" STUB_ACTIVE_RUFH="/data/rufh-partial/active.part" "$SETUP" purge-partials --yes --compose-dir "$d"
assert_ok "10b: owned & active kept, unowned & empty dir deleted" bash -c '[ -f "'"$d/library/rufh-partial/keep.part"'" ] && [ -f "'"$d/library/rufh-partial/keep.part.xmp"'" ] && [ -f "'"$d/library/rufh-partial/active.part"'" ] && [ ! -e "'"$d/library/rufh-partial/sub/drop.part"'" ] && [ ! -d "'"$d/library/rufh-partial/sub"'" ]'
assert_ok "10c: status read-only smoke check" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" status --compose-dir "$d"
d10s=$(mkcase t10sym); rmdir "$d10s/library/rufh-partial"; ln -s /tmp "$d10s/library/rufh-partial"
assert_fail "10d: purge-partials refuses symlink rufh-partial" "refusing symlink" env STUB_STATE="$d10s/state" STUB_MEDIA_DIR="$d10s/library" "$SETUP" purge-partials --yes --compose-dir "$d10s"
mkdir -p "$d/rufh-backups/snapshot-install-20261213T060000Z" "$d/rufh-backups/snapshot-downgrade-20261213T070000Z" "$d/rufh-backups/snapshot-pre-restore-20261213T063000Z" "$d/rufh-backups/snapshot-backup-20261213T080000Z"
assert_ok "10e: status picks newest snapshot by timestamp" bash -c 'STUB_STATE="'"$d/state"'" STUB_MEDIA_DIR="'"$d/library"'" "'"$SETUP"'" status --compose-dir "'"$d"'" | grep -q "Latest snapshot:  '"$d"'/rufh-backups/snapshot-backup-20261213T080000Z$"'
d=$(mkcase t10new)
printf 'active' > "$d/library/rufh-partial/active.part"
assert_ok "10f: purge-partials while an upload starts" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_ACTIVE_RUFH="/data/rufh-partial/active.part" STUB_NEW_UPLOAD="$d/library/rufh-partial/new.part" "$SETUP" purge-partials --yes --compose-dir "$d"
assert_ok "10g: the file of the new upload is kept" test -f "$d/library/rufh-partial/new.part"

# 11. --keep prunes old snapshots, but never the newest pre-RUFH one; without it nothing is deleted
d=$(mkcase t11); mkdir -m 0700 "$d/rufh-backups"
seed_snapshots() {
  local ts had
  for ts in 1 2 3 4; do
    had=1; [ "$ts" = 2 ] && had=0
    mkdir -p "$d/rufh-backups/snapshot-backup-2026010${ts}T000000Z"
    printf 'TIMESTAMP=2026010%sT000000Z\nHAD_RUFH=%s\n' "$ts" "$had" > "$d/rufh-backups/snapshot-backup-2026010${ts}T000000Z/snapshot.meta"
  done
}
seed_snapshots; mkdir "$d/rufh-backups/snapshot-mine"
left() { (cd "$d/rufh-backups" && printf '%s ' snapshot-*-2026010*) | grep -o '2026010.' | tr -d '\n'; }
assert_ok "11a: backup without --keep reports the snapshots" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" backup --yes --compose-dir "$d"
assert_ok "11b: nothing deleted without --keep" test "$(grep -c 'Snapshots: 5 ' "$TMP/out") $(left)" = "1 20260101202601022026010320260104"
assert_fail "11c: --keep 0 refused" "positive number" env STUB_STATE="$d/state" "$SETUP" backup --yes --compose-dir "$d" --keep 0
assert_fail "11d: --keep refused for restore" "only for" env STUB_STATE="$d/state" "$SETUP" restore --yes --compose-dir "$d" --keep 2
assert_fail "11e: failed install" "automatic recovery" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_CONTAINER_IMG_ID=sha256:other "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST" --keep 1
assert_ok "11f: a failed install deletes no snapshot" test -d "$d/rufh-backups/snapshot-backup-20260101T000000Z"
find "$d/rufh-backups" -maxdepth 1 -name 'snapshot-*' ! -name 'snapshot-*-2026010*' ! -name snapshot-mine -exec rm -r {} +
assert_ok "11g: backup --keep 2" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" backup --yes --compose-dir "$d" --keep 2
assert_ok "11h: newest two and the pre-RUFH snapshot kept, unknown folder untouched" bash -c 'cd "'"$d/rufh-backups"'" && [ ! -e snapshot-backup-20260101T000000Z ] && [ -d snapshot-backup-20260102T000000Z ] && [ ! -e snapshot-backup-20260103T000000Z ] && [ -d snapshot-backup-20260104T000000Z ] && [ -d snapshot-mine ] && [ "$(ls -d snapshot-* | wc -l)" = 4 ]'

# 12. Nothing is pulled before the user agrees
d=$(mkcase t12)
assert_fail "12a: install declined at the download prompt" "Aborted" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_BAD_DIGEST=1 script -qec "'$SETUP' install --compose-dir '$d' --digest $DIGEST" /dev/null <<< n
assert_fail "12b: downgrade declined at the download prompt" "Aborted" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" script -qec "'$SETUP' downgrade --compose-dir '$d'" /dev/null <<< n
assert_ok "12c: nothing pulled or stopped" bash -c '! grep -Eq "^(pull|compose stop)" "'"$d/state/calls.log"'" 2>/dev/null'

# 13. The helper containers get no network, and those that only read an image can change nothing
d=$(mkcase t13)
assert_ok "13a: install" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" install --yes --compose-dir "$d" --digest "$DIGEST"
assert_ok "13b: downgrade" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" "$SETUP" downgrade --yes --compose-dir "$d"
assert_ok "13c: image checks isolated" awk '/^run /{n++; if (!/ --network none / || !/ --read-only / || !/ --cap-drop ALL /) bad=1} END{exit !(n>1 && !bad)}' "$d/state/calls.log"
d=$(mkcase t13vol)
assert_ok "13d: purge-partials on a Docker volume" env STUB_STATE="$d/state" STUB_MEDIA_DIR=media-volume "$SETUP" purge-partials --yes --compose-dir "$d"
assert_ok "13e: media checks have no network" awk '/^run /{n++; if (!/ --network none /) bad=1} END{exit !(n>0 && !bad)}' "$d/state/calls.log"

# 14. Without --yes, every step is explained and asked for first; --auto asks once, for all of them
d=$(mkcase t14)
assert_ok "14a: install asks before each step" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" script -qec "'$SETUP' install --compose-dir '$d' --digest $DIGEST" /dev/null <<< $'y\ny\ny'
said "14b: and explains the last one" "Step 3 of 3: Point immich-server at the RUFH image"
assert_fail "14c: downgrade refuses a fork image under another name" "still a fork image" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" STUB_STOCK_IS_FORK=1 "$SETUP" downgrade --yes --compose-dir "$d"
d=$(mkcase t14no)
assert_fail "14d: install declined at its last step" "Aborted" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" script -qec "'$SETUP' install --compose-dir '$d' --digest $DIGEST" /dev/null <<< $'y\ny\nn'
said "14e: says nothing was changed" "nothing was changed; restarting"
assert_ok "14f: no override, services started again, nothing left in progress" bash -c '[ ! -e "'"$d"'/docker-compose.override.yml" ] && [ ! -e "'"$d"'/state/stopped" ] && [ ! -e "'"$d"'/rufh-backups/.in-progress" ]'
d=$(mkcase t14auto)
assert_ok "14g: --auto asks once" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" script -qec "'$SETUP' install --auto --compose-dir '$d' --digest $DIGEST" /dev/null <<< y
said "14h: for the whole plan" "Take all 3 steps without asking again"
unsaid "14i: and not before each step" "Take this step"
d=$(mkcase t14autono)
assert_fail "14j: --auto declined" "Aborted" env STUB_STATE="$d/state" STUB_MEDIA_DIR="$d/library" script -qec "'$SETUP' install --auto --compose-dir '$d' --digest $DIGEST" /dev/null <<< n
assert_ok "14k: stops nothing" bash -c '! grep -qs "compose stop" "'"$d"'/state/calls.log"'
assert_fail "14l: --auto with --yes refused" "only one of them" env STUB_STATE="$d/state" "$SETUP" install --auto --yes --compose-dir "$d" --digest "$DIGEST"

echo "Summary: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
