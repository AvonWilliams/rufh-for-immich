#!/usr/bin/env bash
# Upgrade, rollback and way-back checks for an image of this fork. Everything runs in throwaway containers: every
# container, volume and network is named rufh-migtest* and no other running server is touched.
#
#   ./run.sh A            standard Immich -> the fork
#   ./run.sh B <tag>      an earlier release of the fork -> the fork
#   ./run.sh R2 <tag>     an earlier release -> the fork -> the earlier release, by switching the image only
#   ./run.sh P1           standard Immich -> the fork -> standard Immich -> the fork, by switching the image only
#   ./run.sh P2           an old-layout build -> the fork -> standard Immich -> the fork
#   ./run.sh P3           the server is killed in the middle of the one-time move from the old layout
#   ./run.sh P4           Immich's documented database backup and restore
#   ./run.sh P5           immich-admin rufh-doctor and rufh-purge
#   ./run.sh P6           Immich's restore from the web UI, of a fork backup and of a standard backup
#   ./run.sh P7           rufh/revert-to-immich.sh: back to standard Immich without the fork's image, on both layouts
#   ./run.sh P8           rufh/rufh-setup.sh on a Compose stack: install, restore, undo the restore, downgrade
#   ./run.sh static       checks of the migration files only
#   ./run.sh smoke <url>  upload smoke test against a stack that this script has seeded
#   ./run.sh down         remove every rufh-migtest object
#
#   MIGTEST_FORK    the fork's image, without a tag (required)
#   MIGTEST_TARGET  the tag or the sha256 digest to check (required)
#   MIGTEST_STOCK   the standard Immich image
#   MIGTEST_OLD     tag of a pre-release build, whose table was in Immich's own schema (the old layout). Those
#                   builds were never published. Without it P2 and P3 are skipped, and P5 checks the new layout only.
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
FORK=${MIGTEST_FORK:-}
TARGET=${MIGTEST_TARGET:-}
OLD=${MIGTEST_OLD:-}
case "$TARGET" in
  sha256:*) TARGET_IMAGE=$FORK@$TARGET ;;
  *) TARGET_IMAGE=$FORK:$TARGET ;;
esac
DB_IMAGE=ghcr.io/immich-app/postgres:14-vectorchord0.4.3
REDIS_IMAGE=valkey/valkey:9
MIN_FREE_GB=5
PULL_ATTEMPTS=${MIGTEST_PULL_ATTEMPTS:-10}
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
  # A registry can take a moment to serve an image that was just pushed.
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
  wait_db
}

# Asked over TCP: while PostgreSQL creates a new database, it answers on its socket only.
wait_db() {
  for _ in $(seq 1 60); do
    if docker exec "$DB" pg_isready -h 127.0.0.1 -U postgres -d immich >/dev/null 2>&1; then return 0; fi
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
  run_server "$@"
  wait_server "$1"
}

run_server() {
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

migration_count() {
  local count
  count=$(docker exec "$DB" psql -U postgres -d immich -At -c 'SELECT count(*) FROM kysely_migrations')
  printf '%s' "$count"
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
# fingerprint taken while they run captures a state that never existed; wait until three checks in a row, 5 seconds
# apart, find the job queues empty and the tables unchanged, or give up after three minutes.
settle() {
  # Hashing every column of the tables the fingerprint compares. Watching only asset."updateId" was not enough:
  # the thumbnail and probe jobs write thumbhash, checksum and asset_file rows without touching it, so a slower
  # machine took a dump or a fingerprint while they were still running. Unchanged tables alone were not enough
  # either: when the job worker starts late, the tables stay unchanged before any job has run.
  local last="" now stable=0
  for _ in $(seq 1 36); do
    now=$(docker exec "$DB" psql -U postgres -d immich -At -c \
      "SELECT md5(coalesce(string_agg(t, '|' ORDER BY t), '')) FROM (
         SELECT 'a:'||x::text AS t FROM asset x
         UNION ALL SELECT 'e:'||x::text FROM asset_exif x
         UNION ALL SELECT 'f:'||x::text FROM asset_file x
         UNION ALL SELECT 'al:'||x::text FROM album x
       ) s")
    if [ -n "$now" ] && [ "$now" = "$last" ] && $PY idle --url "$BASE" > /dev/null; then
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
  pull "$TARGET_IMAGE"
  start_db; start_redis
  start_server "$STOCK"
  seed
  fp stock-pre
  log "upgrade to $TARGET"
  docker rm -f "$SERVER" >/dev/null
  start_server "$TARGET_IMAGE"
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
  $PY extras --url "$BASE"
  fp "$tag-pre"
  dump_db "$OUT/db-$tag.dump"
  remove_image "$FORK:$tag"
  log "upgrade $tag dump to $TARGET"
  reset_db "$OUT/db-$tag.dump"
  pull "$TARGET_IMAGE"
  start_server "$TARGET_IMAGE"
  fp "$tag-post"
  $PY compare --before "$tag-pre" --after "$tag-post" --verdict no-loss
  $PY resume --url "$BASE"
  $PY smoke --url "$BASE"
  remove_image "$TARGET_IMAGE"
  log "Scenario B done for $tag"
}

scenario_r2() {
  local prev=$1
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
  pull "$TARGET_IMAGE"
  docker rm -f "$SERVER" >/dev/null
  start_server "$TARGET_IMAGE" always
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
  remove_image "$TARGET_IMAGE"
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

# ---------------------------------------------------------------- the way back to standard Immich
# The fork keeps its table (rufh.asset_upload) and its migration records (rufh.rufh_migrations) in its
# own schema, so a stock server must start on a fork database by switching the image alone.

# Prints "<fork rows in kysely_migrations> <public.asset_upload exists> <rufh.asset_upload exists>".
layout() {
  docker exec "$DB" psql -U postgres -d immich -At -c \
    "SELECT (SELECT count(*) FROM kysely_migrations WHERE name LIKE '%-AddAssetUpload%') || ' ' ||
            (to_regclass('public.asset_upload') IS NOT NULL)::text || ' ' ||
            (to_regclass('rufh.asset_upload') IS NOT NULL)::text"
}

expect_layout() {
  local want=$1 got
  got=$(layout)
  case "$want" in
    new) [ "$got" = "0 false true" ] ;;
    legacy) [ "$got" = "4 true false" ] ;;
  esac || { echo "LAYOUT FAIL: expected $want, got '$got' (fork rows, public table, rufh table)" >&2; exit 3; }
  echo "layout $want: $got"
}

# The stock server must not have refused or failed its migrations.
stock_clean() {
  if docker logs "$SERVER" 2>&1 | grep -E "Migrations failed|Downgrades are not supported|previously executed migration"; then
    echo "STOCK FAIL: the stock server refused the database" >&2
    exit 3
  fi
  echo "stock server started cleanly on the fork database"
}

swap() {
  docker rm -f "$SERVER" >/dev/null
  start_server "$1"
}

scenario_p1() {
  log "P1: $STOCK -> $TARGET -> $STOCK -> $TARGET"
  check_disk 5
  fresh_stack
  pull "$STOCK"
  pull "$TARGET_IMAGE"
  start_db; start_redis
  start_server "$STOCK"
  seed
  fp p1-stock
  swap "$TARGET_IMAGE"
  expect_layout new
  $PY extras --url "$BASE"
  fp p1-fork
  $PY compare --before p1-stock --after p1-fork --verdict no-loss
  log "back to stock by switching the image"
  swap "$STOCK"
  stock_clean
  fp p1-stock-back
  $PY compare --before p1-fork --after p1-stock-back --verdict no-loss
  log "and to the fork again: the unfinished upload resumes"
  swap "$TARGET_IMAGE"
  expect_layout new
  $PY resume --url "$BASE"
  $PY smoke --url "$BASE"
  fp p1-fork-back
  $PY compare --before p1-stock-back --after p1-fork-back --verdict no-loss
  log "P1 done: results under $OUT"
}

scenario_p2() {
  log "P2: $FORK:$OLD -> $TARGET -> $STOCK -> $TARGET"
  check_disk 5
  fresh_stack
  pull "$FORK:$OLD"
  pull "$TARGET_IMAGE"
  pull "$STOCK"
  start_db; start_redis
  start_server "$FORK:$OLD"
  seed
  $PY extras --url "$BASE"
  expect_layout legacy
  fp p2-old
  log "the new build moves the old layout"
  swap "$TARGET_IMAGE"
  expect_layout new
  fp p2-new
  # The four fork records leaving Immich's list are the move itself; compare accepts exactly those.
  $PY compare --before p2-old --after p2-new --verdict no-loss
  log "back to stock by switching the image"
  swap "$STOCK"
  stock_clean
  fp p2-stock
  $PY compare --before p2-new --after p2-stock --verdict no-loss
  log "and to the fork again: the upload left unfinished on $OLD resumes"
  swap "$TARGET_IMAGE"
  fp p2-back
  $PY compare --before p2-stock --after p2-back --verdict no-loss
  $PY resume --url "$BASE"
  $PY smoke --url "$BASE"
  log "P2 done: results under $OUT"
}

scenario_p3() {
  log "P3: $FORK:$OLD layout, $TARGET killed in the middle of the one-time move"
  check_disk 4
  fresh_stack
  pull "$FORK:$OLD"
  pull "$TARGET_IMAGE"
  start_db; start_redis
  start_server "$FORK:$OLD"
  seed
  $PY extras --url "$BASE"
  expect_layout legacy
  fp p3-before
  docker rm -f "$SERVER" >/dev/null
  # Hold the table, so the move blocks inside its transaction on ALTER TABLE ... SET SCHEMA.
  docker exec -d "$DB" psql -U postgres -d immich -c \
    "BEGIN; LOCK TABLE public.asset_upload IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(300); COMMIT;"
  sleep 2
  run_server "$TARGET_IMAGE"
  local blocked=0
  for _ in $(seq 1 60); do
    blocked=$(docker exec "$DB" psql -U postgres -d immich -At -c \
      "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%SET SCHEMA%'")
    [ "$blocked" -ge 1 ] && break
    sleep 1
  done
  [ "$blocked" -ge 1 ] || { echo "P3 FAIL: the move never reached the blocked ALTER" >&2; exit 3; }
  echo "the move is blocked inside its transaction; killing the server"
  docker kill "$SERVER" >/dev/null
  docker rm -f "$SERVER" >/dev/null
  docker exec "$DB" psql -U postgres -d immich -At -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query ILIKE '%pg_sleep(300)%' AND pid <> pg_backend_pid()" >/dev/null
  sleep 2
  # Nothing may have happened: the transaction rolled back as a whole.
  expect_layout legacy
  docker exec "$DB" psql -U postgres -d immich -At -c "SELECT to_regnamespace('rufh') IS NULL" | grep -qx t \
    || { echo "P3 FAIL: the rolled-back move left a rufh schema" >&2; exit 3; }
  log "the next start completes the move"
  start_server "$TARGET_IMAGE"
  expect_layout new
  fp p3-after
  $PY compare --before p3-before --after p3-after --verdict no-loss
  $PY resume --url "$BASE"
  $PY smoke --url "$BASE"
  log "P3 done: results under $OUT"
}

scenario_p4() {
  log "P4: documented single-database backup and restore on $TARGET"
  check_disk 4
  fresh_stack
  pull "$TARGET_IMAGE"
  start_db; start_redis
  start_server "$TARGET_IMAGE"
  seed
  $PY extras --url "$BASE"
  fp p4-before
  dump_one "$OUT/p4-backup.sql.gz"
  docker rm -f "$SERVER" >/dev/null
  reset_db
  restore_one "$OUT/p4-backup.sql.gz"
  start_server "$TARGET_IMAGE"
  expect_layout new
  fp p4-after
  $PY compare --before p4-before --after p4-after --verdict no-loss
  $PY resume --url "$BASE"
  $PY smoke --url "$BASE"
  log "P4 done: results under $OUT"
}

# What Immich's restore from the web UI does: recreate the public schema, then load the dump.
restore_web() {
  docker exec "$DB" psql -U postgres -d immich -v ON_ERROR_STOP=1 -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' >/dev/null
  restore_one "$1"
}

scenario_p6() {
  log "P6: Immich's web restore of a fork backup and of a standard backup on $TARGET"
  check_disk 5
  fresh_stack
  pull "$STOCK"
  pull "$TARGET_IMAGE"
  start_db; start_redis
  start_server "$STOCK"
  seed
  fp p6-stock
  dump_one "$OUT/p6-stock.sql.gz"
  swap "$TARGET_IMAGE"
  $PY extras --url "$BASE"
  fp p6-fork
  dump_one "$OUT/p6-fork.sql.gz"
  log "a backup of the fork, restored on the fork"
  docker rm -f "$SERVER" >/dev/null
  restore_web "$OUT/p6-fork.sql.gz"
  start_server "$TARGET_IMAGE"
  expect_layout new
  fp p6-fork-restored
  $PY compare --before p6-fork --after p6-fork-restored --verdict no-loss
  $PY resume --url "$BASE"
  log "a backup of standard Immich, restored on the fork"
  docker rm -f "$SERVER" >/dev/null
  restore_web "$OUT/p6-stock.sql.gz"
  start_server "$TARGET_IMAGE"
  expect_layout new
  fp p6-stock-restored
  $PY compare --before p6-stock --after p6-stock-restored --verdict no-loss
  $PY smoke --url "$BASE"
  log "P6 done: results under $OUT"
}

# Runs immich-admin inside the server container and fails unless the output matches.
admin_expect() {
  local pattern=$1; shift
  local out
  out=$(docker exec "$SERVER" immich-admin "$@" 2>&1) || true
  printf '%s\n' "$out" | sed 's/^/    /'
  printf '%s\n' "$out" | grep -qE "$pattern" || { echo "ADMIN FAIL: immich-admin $* did not print /$pattern/" >&2; exit 3; }
}

scenario_p5() {
  log "P5: immich-admin rufh-doctor and rufh-purge on $TARGET"
  check_disk 5
  fresh_stack
  pull "$TARGET_IMAGE"
  pull "$STOCK"
  start_db; start_redis
  if [ -n "$OLD" ]; then
    pull "$FORK:$OLD"
    start_server "$FORK:$OLD"
    seed
    $PY extras --url "$BASE"
    expect_layout legacy
    log "the commands on the old layout, before the move"
    docker rm -f "$SERVER" >/dev/null
    # Same database, the new image's CLI only: no server start, so nothing is moved yet.
    docker run --rm --network "$NET" -e DB_HOSTNAME="$DB" -e DB_USERNAME=postgres -e DB_PASSWORD=migtest \
      -e DB_DATABASE_NAME=immich -e REDIS_HOSTNAME="$REDIS" -v "$VOL_UPLOAD":/data -e IMMICH_MEDIA_LOCATION=/data \
      --entrypoint immich-admin "$TARGET_IMAGE" rufh-doctor 2>&1 | tee "$OUT/p5-doctor-legacy.txt" | sed 's/^/    /'
    grep -q "Old layout: 4 fork migration record" "$OUT/p5-doctor-legacy.txt" \
      || { echo "ADMIN FAIL: rufh-doctor did not report the old layout" >&2; exit 3; }
    docker run --rm --network "$NET" -e DB_HOSTNAME="$DB" -e DB_USERNAME=postgres -e DB_PASSWORD=migtest \
      -e DB_DATABASE_NAME=immich -e REDIS_HOSTNAME="$REDIS" -v "$VOL_UPLOAD":/data -e IMMICH_MEDIA_LOCATION=/data \
      --entrypoint immich-admin "$TARGET_IMAGE" rufh-purge --yes 2>&1 | tee "$OUT/p5-purge-legacy.txt" | sed 's/^/    /'
    grep -q "old layout" "$OUT/p5-purge-legacy.txt" || { echo "ADMIN FAIL: rufh-purge did not refuse the old layout" >&2; exit 3; }
    expect_layout legacy
    log "the new build starts and moves the layout"
    start_server "$TARGET_IMAGE"
  else
    start_server "$TARGET_IMAGE"
    seed
    $PY extras --url "$BASE"
  fi
  expect_layout new
  # Each unfinished upload left by extras is reported, with its file on disk.
  admin_expect "Unfinished uploads: [1-9][0-9]* \\(.*\\), [1-9][0-9]* with a file on disk" rufh-doctor
  admin_expect "Would remove [1-9][0-9]* unfinished upload" rufh-purge
  local before files_before assets_before
  before=$(docker exec "$DB" psql -U postgres -d immich -At -c 'SELECT count(*) FROM rufh.asset_upload')
  files_before=$(docker exec "$DB" psql -U postgres -d immich -At -c 'SELECT path FROM rufh.asset_upload')
  assets_before=$(docker exec "$DB" psql -U postgres -d immich -At -c 'SELECT count(*) FROM asset')
  # The fork's settings, with an unrelated setting beside them: the purge must remove only the fork's. The release
  # check's record is in `system_metadata` too.
  docker exec "$DB" psql -U postgres -d immich -q -c "INSERT INTO system_metadata (key, value)
    VALUES ('system-config', '{\"backup\":{\"upload\":{\"maxAgeHours\":72},\"database\":{\"keep\":true}},\"nightlyTasks\":{\"removeStaleUploads\":true},\"newVersionCheck\":{\"rufhEnabled\":true},\"ffmpeg\":{\"crf\":23}}'::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
  docker exec "$DB" psql -U postgres -d immich -q -c "INSERT INTO system_metadata (key, value)
    VALUES ('rufh-release-check-state', '{\"checkedAt\": \"2026-12-08T00:00:00.000Z\"}'::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
  fp p5-before
  docker exec "$DB" psql -U postgres -d immich -q -c 'CREATE TABLE rufh.migtest_not_the_forks (id int)'
  admin_expect "table rufh.migtest_not_the_forks" rufh-purge --yes
  docker exec "$DB" psql -U postgres -d immich -At -c "SELECT (value #> '{backup,upload}' IS NOT NULL)
    AND EXISTS (SELECT 1 FROM system_metadata WHERE key = 'rufh-release-check-state')
    FROM system_metadata WHERE key = 'system-config'" | grep -qx t \
    || { echo "P5 FAIL: the refused purge changed the fork settings" >&2; exit 3; }
  docker exec "$DB" psql -U postgres -d immich -q -c 'DROP TABLE rufh.migtest_not_the_forks'
  fp p5-other
  $PY compare --before p5-before --after p5-other --verdict identical
  admin_expect "Removed $before unfinished upload" rufh-purge --yes
  docker exec "$DB" psql -U postgres -d immich -At -c "SELECT to_regnamespace('rufh') IS NULL" | grep -qx t \
    || { echo "P5 FAIL: the rufh schema is still there after the purge" >&2; exit 3; }
  # Only the fork's settings go; an unrelated key in the same sections stays, and a section left empty goes.
  docker exec "$DB" psql -U postgres -d immich -At -c "SELECT
    value #> '{backup,upload}' IS NULL
    AND value #> '{nightlyTasks,removeStaleUploads}' IS NULL
    AND value #> '{newVersionCheck,rufhEnabled}' IS NULL
    AND value #> '{backup,database}' = '{\"keep\": true}'::jsonb
    AND value #> '{ffmpeg,crf}' = '23'::jsonb
    FROM system_metadata WHERE key = 'system-config'" | grep -qx t \
    || { echo "P5 FAIL: the purge did not remove only the fork settings" >&2; exit 3; }
  [ "$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT count(*) FROM system_metadata
    WHERE key = 'rufh-release-check-state'")" = 0 ] \
    || { echo "P5 FAIL: the release-check record is still there after the purge" >&2; exit 3; }
  [ "$(docker exec "$DB" psql -U postgres -d immich -At -c 'SELECT count(*) FROM asset')" = "$assets_before" ] \
    || { echo "P5 FAIL: the purge changed the finished assets" >&2; exit 3; }
  for f in $files_before; do
    if docker exec "$SERVER" test -e "$f"; then echo "P5 FAIL: $f still on disk after the purge" >&2; exit 3; fi
  done
  fp p5-purged
  local removed=()
  for f in $files_before; do removed+=(--removed-file "${f#/data/}"); done
  $PY compare --before p5-before --after p5-purged --verdict no-loss "${removed[@]}"
  echo "purge removed $before unfinished upload(s), their files and the rufh schema"
  log "stock starts after the purge, and the fork recreates its schema"
  swap "$STOCK"
  stock_clean
  if docker logs "$SERVER" 2>&1 | grep -q "Unknown keys found"; then
    echo "P5 FAIL: stock Immich reported unknown settings after the purge" >&2
    docker logs "$SERVER" 2>&1 | grep "Unknown keys found" >&2
    exit 3
  fi
  swap "$TARGET_IMAGE"
  expect_layout new
  $PY smoke --url "$BASE"
  log "P5 done: results under $OUT"
}

# The script reaches the partial files through the volume itself, so no host path or root access is needed.
revert() {
  "$HERE/../../rufh/revert-to-immich.sh" --env-file /dev/null --db-container "$DB" --db-user postgres --db-name immich \
    --upload-location "$VOL_UPLOAD" "$@"
}

# rufh/revert-to-immich.sh takes a database back to standard Immich without the fork's image, on either layout.
revert_check() {
  local name=$1 table=public.asset_upload files_before f
  [ "$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT to_regclass('rufh.asset_upload') IS NOT NULL")" = t ] \
    && table=rufh.asset_upload
  files_before=$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT path FROM $table")
  [ -n "$files_before" ] || { echo "$name FAIL: no unfinished upload to revert" >&2; exit 3; }
  # An upload row that names a finished photo's own file (as a completed upload's row would, had it survived). The
  # revert must never delete that file; the compare below fails if it disappears.
  local guarded gid
  guarded=$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT a.\"originalPath\" FROM asset a
    WHERE a.\"originalPath\" ~ '^/data/upload/.*/[0-9a-f-]{36}\\.[^/]+$' LIMIT 1")
  [ -n "$guarded" ] || { echo "$name FAIL: no finished photo with a UUID file name to guard" >&2; exit 3; }
  gid=$(basename "$guarded"); gid=${gid%%.*}
  docker exec "$DB" psql -U postgres -d immich -v ON_ERROR_STOP=1 -q -c "INSERT INTO $table
    SELECT (jsonb_populate_record(NULL::$table, to_jsonb(u)
      || jsonb_build_object('id', '$gid', 'path', '$guarded', 'checksum', '\\x01'))).*
    FROM $table u LIMIT 1"
  echo "guard row planted on $guarded"
  # The same for a file that belongs to a finished photo without being its original, such as a sidecar.
  local sidecar_id sidecar
  sidecar_id=$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT gen_random_uuid()")
  sidecar=$(dirname "$guarded")/$sidecar_id.xmp
  docker exec "$SERVER" sh -c 'echo "<x:xmpmeta/>" > "$1"' _ "$sidecar"
  docker exec "$DB" psql -U postgres -d immich -v ON_ERROR_STOP=1 -q -c "INSERT INTO asset_file (\"assetId\", type, path)
    SELECT id, 'sidecar', '$sidecar' FROM asset WHERE \"originalPath\" = '$guarded'" -c "INSERT INTO $table
    SELECT (jsonb_populate_record(NULL::$table, to_jsonb(u)
      || jsonb_build_object('id', '$sidecar_id', 'path', '$sidecar', 'checksum', '\\x02'))).*
    FROM $table u WHERE u.path <> '$guarded' LIMIT 1"
  echo "guard row planted on the sidecar $sidecar"
  # The fork's release check keeps a record of its own in Immich's system_metadata; the way back must remove it.
  docker exec "$DB" psql -U postgres -d immich -q -c "INSERT INTO system_metadata (key, value)
    VALUES ('rufh-release-check-state', '{\"checkedAt\": \"2026-12-08T00:00:00.000Z\"}') ON CONFLICT (key) DO NOTHING"
  # A session of our own stands in for a connected server, so the refusal does not depend on the pool's idle timeout.
  log "the script refuses while something else is connected"
  local held=0 refused=0
  docker exec -d "$DB" psql -U postgres -d immich -c "SELECT pg_sleep(120) /* rufh-migtest-hold */"
  for _ in $(seq 1 30); do
    held=$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT count(*) FROM pg_stat_activity
      WHERE query LIKE '%rufh-migtest-hold%' AND pid <> pg_backend_pid()") || held=0
    [ "${held:-0}" -ge 1 ] && break
    sleep 1
  done
  if [ "$held" -ge 1 ] && ! revert --yes > "$OUT/$name-refused.txt" 2>&1 \
    && grep -q "Stop the Immich server first" "$OUT/$name-refused.txt"; then
    refused=1
  fi
  # End the held session on every path, before any verdict.
  docker exec "$DB" psql -U postgres -d immich -At -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE query LIKE '%rufh-migtest-hold%' AND pid <> pg_backend_pid()" >/dev/null
  # Termination is asynchronous: wait until the session is really gone before the next step counts connections.
  local gone=no
  for _ in $(seq 1 30); do
    if [ "$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT count(*) FROM pg_stat_activity
      WHERE query LIKE '%rufh-migtest-hold%' AND pid <> pg_backend_pid()" 2>/dev/null)" = 0 ]; then gone=yes; break; fi
    sleep 1
  done
  [ "$gone" = yes ] || { echo "$name FAIL: the held session did not end" >&2; exit 3; }
  [ "${held:-0}" -ge 1 ] || { echo "$name FAIL: the held session never connected" >&2; exit 3; }
  [ "$refused" = 1 ] || { cat "$OUT/$name-refused.txt"; echo "$name FAIL: the script did not refuse while another session was connected" >&2; exit 3; }
  docker rm -f "$SERVER" >/dev/null
  # What the owners should be left with: their usage without the unfinished uploads, the guard rows above not counted.
  local quota_sql='SELECT string_agg(id || '"' '"' || "quotaUsageInBytes", '"','"' ORDER BY id) FROM "user"' quota_want
  quota_want=$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT string_agg(o.id || ' ' ||
    greatest(o.\"quotaUsageInBytes\" - coalesce((SELECT sum(u.size) FROM $table u WHERE u.\"ownerId\" = o.id
      AND u.path NOT IN ('$guarded', '$sidecar')), 0), 0), ',' ORDER BY o.id) FROM \"user\" o")
  [ "$quota_want" != "$(docker exec "$DB" psql -U postgres -d immich -At -c "$quota_sql")" ] \
    || { echo "$name FAIL: no quota is reserved before the revert" >&2; exit 3; }
  fp "$name-before"
  log "the dry run changes nothing"
  revert | tee "$OUT/$name-dry.txt" | sed 's/^/    /'
  grep -q "Dry run: nothing was changed" "$OUT/$name-dry.txt" || { echo "$name FAIL: no dry run" >&2; exit 3; }
  fp "$name-dry"
  $PY compare --before "$name-before" --after "$name-dry" --verdict identical
  if [ "$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT to_regnamespace('rufh') IS NOT NULL")" = t ]; then
    log "the script refuses while the rufh schema holds more than the fork"
    docker exec "$DB" psql -U postgres -d immich -q -c 'CREATE TABLE rufh.migtest_not_the_forks (id int)'
    if revert --yes > "$OUT/$name-other.txt" 2>&1 || ! grep -q "table rufh.migtest_not_the_forks" "$OUT/$name-other.txt"; then
      cat "$OUT/$name-other.txt"; echo "$name FAIL: the script did not refuse a rufh schema with another table" >&2; exit 3
    fi
    docker exec "$DB" psql -U postgres -d immich -q -c 'DROP TABLE rufh.migtest_not_the_forks'
    fp "$name-other"
    $PY compare --before "$name-before" --after "$name-other" --verdict identical
  fi
  log "revert"
  revert --yes | tee "$OUT/$name-revert.txt" | sed 's/^/    /'
  [ "$(layout)" = "0 false false" ] || { echo "$name FAIL: fork objects left: $(layout)" >&2; exit 3; }
  [ "$(docker exec "$DB" psql -U postgres -d immich -At -c "$quota_sql")" = "$quota_want" ] \
    || { echo "$name FAIL: the unfinished uploads' quota was not released" >&2; exit 3; }
  docker exec "$DB" psql -U postgres -d immich -At -c "SELECT to_regnamespace('rufh') IS NULL AND NOT EXISTS
    (SELECT 1 FROM migration_overrides WHERE name = 'trigger_asset_upload_updatedAt') AND NOT EXISTS
    (SELECT 1 FROM system_metadata WHERE key = 'rufh-release-check-state')" | grep -qx t \
    || { echo "$name FAIL: the rufh schema, the old trigger override or the release-check record is left" >&2; exit 3; }
  local seen
  for f in $files_before; do
    # Any answer but "absent" fails, so a check that could not look never passes.
    seen=$(docker run --rm --label "$LABEL" -v "$VOL_UPLOAD":/data --entrypoint sh "$DB_IMAGE" \
      -c 'if [ -e "$1" ]; then echo present; else echo absent; fi' _ "$f") || seen="error"
    [ "$seen" = absent ] || { echo "$name FAIL: $f is $seen after the revert" >&2; exit 3; }
  done
  revert | grep -q "Nothing of the fork is left" || { echo "$name FAIL: a second run still finds fork objects" >&2; exit 3; }
  log "standard Immich starts on the reverted database"
  start_server "$STOCK"
  stock_clean
  fp "$name-stock"
  local removed=()
  for f in $files_before; do removed+=(--removed-file "${f#/data/}"); done
  $PY compare --before "$name-before" --after "$name-stock" --verdict no-loss "${removed[@]}"
  log "and the fork starts on it again, with a new schema"
  swap "$TARGET_IMAGE"
  expect_layout new
  $PY smoke --url "$BASE"
}

scenario_p7() {
  log "P7: rufh/revert-to-immich.sh, $TARGET -> $STOCK without the fork's image"
  check_disk 5
  fresh_stack
  pull "$TARGET_IMAGE"
  pull "$STOCK"
  start_db; start_redis
  start_server "$TARGET_IMAGE"
  seed
  $PY extras --url "$BASE"
  expect_layout new
  revert_check p7
  if [ -n "$OLD" ]; then
    log "P7 on the old layout of $OLD"
    fresh_stack
    pull "$FORK:$OLD"
    start_db; start_redis
    start_server "$FORK:$OLD"
    seed
    $PY extras --url "$BASE"
    expect_layout legacy
    revert_check p7-legacy
  fi
  log "P7 done: results under $OUT"
}

# rufh/rufh-setup.sh itself, on a real Compose project. The containers and volumes keep this harness's names, so the
# same seeding and comparison apply.
scenario_p8() {
  log "P8: rufh/rufh-setup.sh, $STOCK -> $TARGET -> restore -> undo -> downgrade"
  local pinned first undo
  P8_DIR=$OUT/compose
  check_disk 5
  fresh_stack
  pull "$STOCK"
  pull "$TARGET_IMAGE"
  pinned=$(docker image inspect --format '{{index .RepoDigests 0}}' "$TARGET_IMAGE")
  rm -rf "$P8_DIR"; mkdir -p "$P8_DIR"
  printf 'DB_USERNAME=postgres\nDB_PASSWORD=migtest\nDB_DATABASE_NAME=immich\n' > "$P8_DIR/.env"
  cat > "$P8_DIR/docker-compose.yml" <<EOF
name: rufh-migtest
services:
  immich-server:
    container_name: $SERVER
    image: $STOCK
    environment:
      DB_HOSTNAME: database
      DB_USERNAME: postgres
      DB_PASSWORD: migtest
      DB_DATABASE_NAME: immich
      REDIS_HOSTNAME: redis
      IMMICH_MACHINE_LEARNING_URL: http://127.0.0.1:1
    volumes: ["upload:/data"]
    ports: ["127.0.0.1:$PORT:2283"]
    depends_on: [database, redis]
  redis:
    container_name: $REDIS
    image: $REDIS_IMAGE
  database:
    container_name: $DB
    image: $DB_IMAGE
    environment: {POSTGRES_USER: postgres, POSTGRES_PASSWORD: migtest, POSTGRES_DB: immich}
    volumes: ["db:/var/lib/postgresql/data"]
volumes:
  upload: {name: $VOL_UPLOAD, external: true}
  db: {name: $VOL_DB, external: true}
networks:
  default: {name: $NET, external: true}
EOF
  docker compose --project-directory "$P8_DIR" up -d database redis
  wait_db
  docker compose --project-directory "$P8_DIR" up -d
  wait_server "$STOCK"
  seed
  fp p8-stock
  setup install --image "$pinned"
  runs "$pinned"
  expect_layout new
  first=$(snapshot install)
  $PY extras --url "$BASE"
  $PY smoke --url "$BASE"
  fp p8-fork
  $PY compare --before p8-stock --after p8-fork --verdict no-loss

  # Stands in for a table that a newer Immich added: the snapshot does not know it, and it depends on one of its tables.
  docker exec "$DB" psql -U postgres -d immich -q -v ON_ERROR_STOP=1 \
    -c 'CREATE TABLE public.migtest_newer (id uuid REFERENCES public."user" (id))'
  setup restore --backup "$first"
  runs "$STOCK"
  stock_clean
  [ "$(docker exec "$DB" psql -U postgres -d immich -At -c "SELECT to_regnamespace('rufh') IS NULL
    AND to_regclass('public.migtest_newer') IS NULL")" = t ] \
    || { echo "P8 FAIL: the restore left a newer table or the rufh schema behind" >&2; exit 3; }
  fp p8-restored
  $PY compare --before p8-stock --after p8-restored --verdict no-loss

  undo=$(snapshot pre-restore)
  setup restore --backup "$undo"
  runs "$pinned"
  expect_layout new
  fp p8-undone
  $PY compare --before p8-fork --after p8-undone --verdict no-loss
  $PY resume --url "$BASE"
  fp p8-resumed

  setup downgrade
  runs "$STOCK"
  stock_clean
  [ "$(layout)" = "0 false false" ] || { echo "P8 FAIL: fork objects left: $(layout)" >&2; exit 3; }
  fp p8-downgraded
  $PY compare --before p8-resumed --after p8-downgraded --verdict no-loss
  log "P8 done: results under $OUT"
}

setup() {
  log "rufh-setup.sh $*"
  "$HERE/../../rufh/rufh-setup.sh" "$@" --yes --compose-dir "$P8_DIR" || { echo "P8 FAIL: rufh-setup.sh $1" >&2; exit 3; }
  wait_server "after $1"
}

snapshot() { find "$P8_DIR/rufh-backups" -maxdepth 1 -name "snapshot-$1-*" | sort | tail -1; }

runs() {
  [ "$(docker inspect -f '{{.Config.Image}}' "$SERVER")" = "$1" ] || { echo "P8 FAIL: the server does not run $1" >&2; exit 3; }
}

need_images() {
  [ -n "$FORK" ] && [ -n "$TARGET" ] || { echo "set MIGTEST_FORK and MIGTEST_TARGET" >&2; exit 2; }
}

case "${1:-}" in
  A|B|R2|P1|P2|P3|P4|P5|P6|P7|P8) need_images ;;
esac
case "${1:-}" in
  B|R2) [ -n "${2:-}" ] || { echo "usage: $0 $1 <tag>" >&2; exit 2; } ;;
  P2|P3) [ -n "$OLD" ] || { echo "$1 SKIPPED: no MIGTEST_OLD image"; exit 0; } ;;
esac

case "${1:-}" in
  A) scenario_a ;;
  B) scenario_b "$2" ;;
  R2) scenario_r2 "$2" ;;
  P1) scenario_p1 ;;
  P2) scenario_p2 ;;
  P3) scenario_p3 ;;
  P4) scenario_p4 ;;
  P5) scenario_p5 ;;
  P6) scenario_p6 ;;
  P7) scenario_p7 ;;
  P8) scenario_p8 ;;
  static) shift; python3 "$HERE/static_checks.py" "${1:-$HERE/../..}" "${@:2}" ;;
  smoke) $PY smoke --url "${2:-$BASE}" ;;
  down) teardown; echo "rufh-migtest objects removed" ;;
  *) echo "usage: $0 {A|B <tag>|R2 <tag>|P1|P2|P3|P4|P5|P6|P7|P8|static|smoke [url]|down}" >&2; exit 2 ;;
esac
