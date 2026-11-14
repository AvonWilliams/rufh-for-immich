#!/usr/bin/env bash
# Migration-safety harness. Every container, volume and network it creates is named rufh-migtest*.
# It never touches another running server: every container, volume and network it creates is named rufh-migtest*.
#
#   ./run.sh A            stock v3.3.5 -> rufh-v25
#   ./run.sh B <tag>      one older fork tag -> rufh-v25 (one image in the local store at a time)
#   ./run.sh C            rufh-v25 -> stock refusal, then dump-restore and the exit script
#   ./run.sh R            rufh-v22 -> rufh-v23 -> rufh-v22, following the release notes' rollback text
#   ./run.sh R2           rufh-v24 -> rufh-v25 -> rufh-v24, image swap only (no migration)
#   ./run.sh static       code-level checks only
#   ./run.sh smoke <url>  upload smoke test against an already-running stack
#   ./run.sh down         remove every rufh-migtest object (label/name scoped only)
#   MIGTEST_TARGET=tag overrides the upgrade target (default rufh-v25); MIGTEST_STOCK=image overrides stock
#
# Results go to $MIGTEST_OUT (default /tmp/rufh-migtest).

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
OUT=${MIGTEST_OUT:-/tmp/rufh-migtest}
PORT=${MIGTEST_PORT:-22871}
BASE=http://127.0.0.1:$PORT
NET=rufh-migtest-net
DB=rufh-migtest-db
REDIS=rufh-migtest-redis
SERVER=rufh-migtest-server
VOL_DB=rufh-migtest-db-data
VOL_UPLOAD=rufh-migtest-upload
LABEL=rufh-migtest=1
STOCK=${MIGTEST_STOCK:-ghcr.io/immich-app/immich-server:release}
FORK=ghcr.io/avonwilliams/immich-rufh-server
TARGET=${MIGTEST_TARGET:-rufh-v25}
DB_IMAGE=ghcr.io/immich-app/postgres:14-vectorchord0.4.3
REDIS_IMAGE=valkey/valkey:9
MIN_FREE_GB=5
PULL_ATTEMPTS=${MIGTEST_PULL_ATTEMPTS:-60}
PULL_SLEEP=${MIGTEST_PULL_SLEEP:-30}
IMAGE_DIR=${MIGTEST_IMAGE_DIR:-$OUT/images}
PY="python3 $HERE/harness.py --outdir $OUT"

log() { printf '\n=== %s\n' "$*"; }

check_disk() {
  local need=${1:-2}
  local free
  free=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
  echo "root filesystem free: ${free}G (need at least ${need}G, floor ${MIN_FREE_GB}G)"
  if [ "$free" -lt "$need" ] || [ "$free" -lt "$MIN_FREE_GB" ]; then
    echo "STOP: not enough space on / for this step" >&2
    exit 3
  fi
}

pull() {
  local image=$1 attempt=1
  if docker image inspect "$image" >/dev/null 2>&1; then
    echo "image already local: $image"
    return 0
  fi
  check_disk 3
  # RUFH-FIX step 152: on a tag push the image build and this check start together, so the tag can be missing for the first minutes.
  until docker pull "$image"; do
    if [ "$attempt" -ge "$PULL_ATTEMPTS" ]; then
      echo "STOP: could not pull $image after $attempt attempts" >&2
      exit 3
    fi
    attempt=$((attempt + 1))
    echo "pull failed, retrying in ${PULL_SLEEP}s (attempt $attempt of $PULL_ATTEMPTS)"
    sleep "$PULL_SLEEP"
  done
}

fresh_stack() {
  teardown
  docker network create --label "$LABEL" "$NET" >/dev/null
  docker volume create --label "$LABEL" "$VOL_DB" >/dev/null
  docker volume create --label "$LABEL" "$VOL_UPLOAD" >/dev/null
  mkdir -p "$OUT"
}

start_db() {
  docker run -d --name "$DB" --label "$LABEL" --network "$NET" \
    -e POSTGRES_PASSWORD=migtest -e POSTGRES_USER=postgres -e POSTGRES_DB=immich \
    -v "$VOL_DB":/var/lib/postgresql/data "$DB_IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    if docker exec "$DB" pg_isready -U postgres -d immich >/dev/null 2>&1; then return 0; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$DB" 2>/dev/null)" != "true" ]; then
      echo "database container exited" >&2; docker logs "$DB" >&2; exit 1
    fi
    sleep 2
  done
  echo "database did not become ready" >&2; exit 1
}

start_redis() {
  docker run -d --name "$REDIS" --label "$LABEL" --network "$NET" "$REDIS_IMAGE" >/dev/null
}

start_server() {
  local image=$1
  local restart_policy=${2:-}
  local restart_arg=()
  [ "$restart_policy" = always ] && restart_arg=(--restart always)
  docker run -d --name "$SERVER" --label "$LABEL" --network "$NET" "${restart_arg[@]}" \
    -p "127.0.0.1:$PORT:2283" -v "$VOL_UPLOAD":/data \
    -e IMMICH_MEDIA_LOCATION=/data \
    -e DB_HOSTNAME="$DB" -e DB_USERNAME=postgres -e DB_PASSWORD=migtest -e DB_DATABASE_NAME=immich \
    -e REDIS_HOSTNAME="$REDIS" \
    -e IMMICH_MACHINE_LEARNING_URL=http://127.0.0.1:1 \
    -e LOG_LEVEL=log \
    "$image" >/dev/null
  wait_server "$image"
}

wait_server() {
  local image=$1
  for _ in $(seq 1 120); do
    if curl -fsS "$BASE/api/server/ping" >/dev/null 2>&1; then
      echo "server up: $image"
      return 0
    fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$SERVER" 2>/dev/null)" != "true" ]; then
      echo "server container exited: $image" >&2
      docker logs "$SERVER" 2>&1 | tail -40 >&2
      return 1
    fi
    sleep 2
  done
  echo "server did not answer ping: $image" >&2
  docker logs "$SERVER" 2>&1 | tail -40 >&2
  return 1
}

dump_db() {
  local file=$1
  docker exec "$DB" pg_dump -U postgres -Fc immich > "$file"
  echo "database dumped: $file ($(stat -c%s "$file") bytes)"
}

dump_all() {
  local file=$1
  docker exec "$DB" pg_dumpall -U postgres --clean --if-exists | gzip > "$file"
  echo "cluster dumped the stack-C way: $file ($(stat -c%s "$file") bytes)"
}

restore_all() {
  local file=$1
  docker exec -i "$DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 < "$file"
}

# The documented backup command (docs/docs/administration/backup-and-restore.md, "Restore via Command Line").
dump_one() {
  local file=$1
  docker exec -t "$DB" pg_dump --clean --if-exists --dbname=immich --username=postgres | gzip > "$file"
  echo "database dumped the documented way: $file ($(stat -c%s "$file") bytes)"
}

# The documented restore command, with the container name of this harness and nothing else changed.
restore_one() {
  local file=$1
  gunzip --stdout "$file" \
  | sed "s/SELECT pg_catalog.set_config('search_path', '', false);/SELECT pg_catalog.set_config('search_path', 'public, pg_catalog', true);/g" \
  | docker exec -i "$DB" psql --dbname=immich --username=postgres --single-transaction --set ON_ERROR_STOP=on
}

# The legacy variant for a whole-cluster dump: the three postgres role statements removed, no single
# transaction and no ON_ERROR_STOP, connected to the postgres database because the dump creates immich.
restore_legacy() {
  local file=$1
  gunzip --stdout "$file" \
  | sed -e '/^DROP ROLE IF EXISTS postgres;$/d' \
        -e '/^CREATE ROLE postgres;$/d' \
        -e '/^ALTER ROLE postgres WITH /d' \
        -e "s/SELECT pg_catalog.set_config('search_path', '', false);/SELECT pg_catalog.set_config('search_path', 'public, pg_catalog', true);/g" \
  | docker exec -i "$DB" psql --dbname=postgres --username=postgres
}

connections() {
  docker exec "$DB" psql -U postgres -d immich -At -c \
    "SELECT count(*) FROM pg_stat_activity WHERE datname = 'immich' AND pid <> pg_backend_pid()"
}

migration_count() {
  local count
  count=$(docker exec "$DB" psql -U postgres -d immich -At -c 'SELECT count(*) FROM kysely_migrations')
  printf '%s' "$count"
}

row_counts() {
  docker exec "$DB" psql -U postgres -d immich -At -c \
    "SELECT 'asset', count(*) FROM asset UNION ALL SELECT 'album', count(*) FROM album" | tr '\n' ' '
}

save_image() {
  local image=$1 file=$2
  mkdir -p "$(dirname "$file")"
  docker save "$image" | gzip > "$file"
  echo "image saved: $file ($(stat -c%s "$file") bytes)"
}

load_image() {
  local file=$1
  gzip -dc "$file" | docker load
}

reset_db() {
  local file=${1:-}
  docker rm -f "$SERVER" >/dev/null 2>&1 || true
  docker exec "$DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -c 'DROP DATABASE IF EXISTS immich WITH (FORCE)' >/dev/null
  docker exec "$DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -c 'CREATE DATABASE immich' >/dev/null
  if [ -n "$file" ]; then
    docker exec -i "$DB" pg_restore -U postgres -d immich --no-owner < "$file"
    echo "database restored: $file"
  fi
}

remove_image() {
  local image=$1
  docker rm -f "$SERVER" >/dev/null 2>&1 || true
  docker rmi "$image" >/dev/null 2>&1 || true
  echo "image removed: $image"
}

teardown() {
  docker rm -f "$SERVER" "$REDIS" "$DB" >/dev/null 2>&1 || true
  docker volume rm "$VOL_DB" "$VOL_UPLOAD" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}

seed() {
  $PY seed --url "$BASE"
  settle
}

# Seeding queues thumbnail and probe jobs that rewrite asset and asset_file rows a few seconds later. A dump or a
# fingerprint taken while they run captures a state that never existed; wait until nothing changed for 10 seconds.
settle() {
  # Hashing every column of the tables the fingerprint compares. Watching only asset."updateId" was not enough:
  # the thumbnail and probe jobs write thumbhash, checksum and asset_file rows without touching it, so a slower
  # machine took a dump or a fingerprint while they were still running.
  local last="" now stable=0
  for _ in $(seq 1 24); do
    now=$(docker exec "$DB" psql -U postgres -d immich -At -c \
      "SELECT md5(coalesce(string_agg(t, '|' ORDER BY t), '')) FROM (
         SELECT 'a:'||x::text AS t FROM asset x
         UNION ALL SELECT 'e:'||x::text FROM asset_exif x
         UNION ALL SELECT 'f:'||x::text FROM asset_file x
         UNION ALL SELECT 'al:'||x::text FROM album x
       ) s")
    if [ -n "$now" ] && [ "$now" = "$last" ]; then
      stable=$((stable + 1))
      if [ "$stable" -ge 3 ]; then echo "jobs settled ($now)"; return 0; fi
    else
      stable=0
    fi
    last=$now
    sleep 5
  done
  echo "jobs did not settle; continuing anyway" >&2
}

fp() {
  settle
  $PY fingerprint --phase "$1"
}

scenario_a() {
  log "Scenario A: $STOCK -> $TARGET"
  check_disk 5
  fresh_stack
  pull "$STOCK"
  pull "$FORK:$TARGET"
  start_db; start_redis
  start_server "$STOCK"
  seed
  fp stock-pre
  log "upgrade to $TARGET"
  docker rm -f "$SERVER" >/dev/null
  start_server "$FORK:$TARGET"
  fp fork-post
  $PY compare --before stock-pre --after fork-post --verdict no-loss
  $PY smoke --url "$BASE"
  fp fork-post-smoke
  log "Scenario A done: results under $OUT"
}

scenario_b() {
  local tag=$1
  log "Scenario B: $tag -> $TARGET"
  check_disk 4
  fresh_stack
  pull "$FORK:$tag"
  start_db; start_redis
  start_server "$FORK:$tag"
  seed
  $PY extras --url "$BASE" || echo "extras failed on $tag"
  fp "$tag-pre"
  dump_db "$OUT/db-$tag.dump"
  remove_image "$FORK:$tag"
  log "upgrade $tag dump to $TARGET"
  reset_db "$OUT/db-$tag.dump"
  pull "$FORK:$TARGET"
  start_server "$FORK:$TARGET"
  fp "$tag-post"
  $PY compare --before "$tag-pre" --after "$tag-post" --verdict no-loss
  $PY resume --url "$BASE" || echo "resume of the pre-upgrade unfinished upload failed"
  $PY smoke --url "$BASE"
  remove_image "$FORK:$TARGET"
  log "Scenario B done for $tag"
}

scenario_c() {
  log "Scenario C: $TARGET -> $STOCK"
  check_disk 5
  fresh_stack
  pull "$STOCK"
  start_db; start_redis
  start_server "$STOCK"
  seed
  fp c-stock-pre
  dump_db "$OUT/c-stock-pre.dump"

  local free
  free=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
  if [ "$free" -lt 3 ]; then echo "STOP: need 3G free to pull the fork image" >&2; exit 3; fi
  pull "$FORK:$TARGET"
  docker rm -f "$SERVER" >/dev/null
  start_server "$FORK:$TARGET"
  $PY extras --url "$BASE"
  fp c-fork
  dump_db "$OUT/c-fork.dump"
  remove_image "$FORK:$TARGET"

  log "1. stock server on the fork database (expected: refusal)"
  docker rm -f "$SERVER" >/dev/null
  start_server "$STOCK" && echo "UNEXPECTED: stock server started on a fork database" || \
    echo "expected refusal recorded in $OUT/c-stock-on-fork.log"
  docker logs "$SERVER" > "$OUT/c-stock-on-fork.log" 2>&1 || true
  docker rm -f "$SERVER" >/dev/null 2>&1 || true

  log "2. stock server on the pre-upgrade dump (data intactness)"
  reset_db "$OUT/c-stock-pre.dump"
  start_server "$STOCK"
  fp c-restore-pre
  $PY compare --before c-stock-pre --after c-restore-pre --verdict no-loss
  docker rm -f "$SERVER" >/dev/null

  log "3. stock server after the exit script on the fork database"
  reset_db "$OUT/c-fork.dump"
  docker exec -i "$DB" psql -U postgres -d immich -v ON_ERROR_STOP=1 < "$HERE/rufh-exit.sql"
  start_server "$STOCK"
  fp c-after-exit
  # The exit script removes only fork objects, so the right comparison is the fork database just before it ran,
  # not the stock database from before the upgrade (which the fork's own test uploads have since changed).
  $PY compare --before c-fork --after c-after-exit --verdict exit
  echo "--- schema-check after exit:"
  docker logs "$SERVER" 2>&1 | grep -i "migration\|schema" | tail -20
  log "Scenario C done: results under $OUT"
}

scenario_r() {
  log "Scenario R1: rollback drill rufh-v22 -> rufh-v23 -> rufh-v22, following the release notes' text"
  local saved=$IMAGE_DIR/rufh-v22.tgz
  check_disk 5
  fresh_stack
  pull "$FORK:rufh-v22"
  start_db; start_redis
  start_server "$FORK:rufh-v22" always
  seed
  fp r-pre

  log "1. backup, documented command, plus the same state as a legacy whole-cluster dump"
  dump_one "$OUT/r-pre.sql.gz"
  dump_all "$OUT/r-pre-all.sql.gz"

  log "2. upgrade to rufh-v23 (one migration), write after the dump"
  save_image "$FORK:rufh-v22" "$saved"
  remove_image "$FORK:rufh-v22"
  pull "$FORK:rufh-v23"
  docker rm -f "$SERVER" >/dev/null
  start_server "$FORK:rufh-v23" always
  $PY postupgrade --url "$BASE"
  fp r-post
  $PY compare --before r-pre --after r-post

  log "3. rollback: stop the server, confirm no connections, documented restore, verify"
  docker rm -f "$SERVER" >/dev/null
  local conns
  conns=$(connections)
  echo "connections to immich other than ours: $conns (must be 0)"
  [ "$conns" = "0" ] || { echo "STOP: the database still has connections" >&2; exit 4; }
  restore_one "$OUT/r-pre.sql.gz"
  local count
  count=$(migration_count)
  echo "kysely_migrations after restore: $count (expect 107)"
  [ "$count" = "107" ] || { echo "STOP: wrong migration count after the restore" >&2; exit 5; }
  echo "row counts after restore: $(row_counts)(dump: asset 23, album 1)"

  log "4. fingerprint the restored database with the server still stopped, then boot rufh-v22"
  fp r-rollback
  $PY compare --before r-pre --after r-rollback --verdict identical
  remove_image "$FORK:rufh-v23"
  load_image "$saved"
  start_server "$FORK:rufh-v22" always
  docker exec "$SERVER" immich-admin schema-check 2>&1 | grep -iE "migrations|drift|enum" | head -12 || true

  log "5. legacy variant: upgrade again, restore the whole-cluster dump with the three role lines removed"
  docker rm -f "$SERVER" >/dev/null
  pull "$FORK:rufh-v23"
  start_server "$FORK:rufh-v23" always
  docker rm -f "$SERVER" >/dev/null
  conns=$(connections)
  echo "connections to immich other than ours: $conns (must be 0)"
  [ "$conns" = "0" ] || { echo "STOP: the database still has connections" >&2; exit 4; }
  restore_legacy "$OUT/r-pre-all.sql.gz"
  count=$(migration_count)
  echo "kysely_migrations after the legacy restore: $count (expect 107)"
  [ "$count" = "107" ] || { echo "STOP: wrong migration count after the legacy restore" >&2; exit 5; }
  fp r-legacy
  $PY compare --before r-pre --after r-legacy --verdict identical
  remove_image "$FORK:rufh-v23"
  load_image "$saved"
  start_server "$FORK:rufh-v22" always
  docker exec "$SERVER" immich-admin schema-check 2>&1 | grep -iE "migrations|drift|enum" | head -12 || true

  log "Scenario R1 done: results under $OUT"
}

scenario_r2() {
  local prev=${2:-rufh-v24}
  log "Scenario R2: no-migration rollback, $prev -> $TARGET -> $prev (image swap only)"
  local saved=$IMAGE_DIR/$prev.tgz
  check_disk 6
  fresh_stack
  pull "$FORK:$prev"
  start_db; start_redis
  start_server "$FORK:$prev" always
  seed
  fp r2-pre
  local before after
  before=$(migration_count)
  echo "kysely_migrations before: $before"
  save_image "$FORK:$prev" "$saved"
  remove_image "$FORK:$prev"
  pull "$FORK:$TARGET"
  docker rm -f "$SERVER" >/dev/null
  start_server "$FORK:$TARGET" always
  after=$(migration_count)
  echo "kysely_migrations on $TARGET: $after"
  if [ "$after" != "$before" ]; then
    # An image swap is not the rollback for a release that applies a migration: the older image refuses to start
    # on the newer schema. Say so and stop cleanly; the dump-restore procedure is the rollback in that case.
    echo "R2 SKIPPED: $TARGET applies a migration ($before -> $after); use the dump-restore rollback"
    return 0
  fi
  fp r2-upgraded
  $PY compare --before r2-pre --after r2-upgraded --verdict no-loss
  $PY smoke --url "$BASE"

  log "rollback: recreate on $prev, no database step"
  docker rm -f "$SERVER" >/dev/null
  remove_image "$FORK:$TARGET"
  load_image "$saved"
  start_server "$FORK:$prev" always
  fp r2-rollback
  # Rollback claim: the schema and data written by the newer tag are intact on the older one. Compare with the
  # newer tag's state, not with the state before it booted (jobs and the smoke test run in between).
  $PY compare --before r2-upgraded --after r2-rollback --verdict no-loss
  echo "kysely_migrations after rollback: $(migration_count)"
  $PY smoke --url "$BASE"
  echo "--- startup migration lines:"
  docker logs "$SERVER" 2>&1 | grep -i "migration" | tail -10
  log "Scenario R2 done"
}

case "${1:-}" in
  A) scenario_a ;;
  R) scenario_r ;;
  R2) scenario_r2 ;;
  B) [ -n "${2:-}" ] || { echo "usage: $0 B <tag>" >&2; exit 2; }; scenario_b "$2" ;;
  C) scenario_c ;;
  static) python3 "$HERE/static_checks.py" "${2:-$HERE/../../immich-rufh}" ;;
  smoke) $PY smoke --url "${2:-$BASE}" ;;
  down) teardown; echo "rufh-migtest objects removed" ;;
  *) echo "usage: $0 {A|B <tag>|C|R|static|smoke [url]|down}" >&2; exit 2 ;;
esac
