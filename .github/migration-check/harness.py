#!/usr/bin/env python3
"""Migration-safety harness helpers: seed a throwaway Immich, fingerprint it, smoke-test uploads.

Every docker object this touches is named with the rufh-migtest prefix (created by run.sh).
Python standard library only, so it runs on the host without installs.
"""

import argparse
import hashlib
import http.client
import json
import os
import random
import struct
import subprocess
import sys
import time
import urllib.parse
import uuid
import zlib

DB_CONTAINER = "rufh-migtest-db"
SERVER_CONTAINER = "rufh-migtest-server"
UPLOAD_VOLUME = "rufh-migtest-upload"
# Where the fork keeps unfinished uploads; a start moves an older release's unfinished files there.
PARTIAL_FOLDER = "rufh-partial"
# Records that a pre-release build kept in Immich's own migration list (the old layout). A current build moves them
# into the fork's own schema; their going away on that upgrade is the move, not a loss.
MOVED_FORK_MIGRATIONS = {
    "1792998482788-AddAssetUploadTable",
    "1793045122648-AddAssetUploadVisibility",
    "1794048433474-AddAssetUploadSharedLink",
    "1794700000000-AddAssetUploadMetadata",
}

# The most a server start cuts off an unfinished upload (UPLOAD_ROLLBACK_BYTES on the server)
ROLLBACK_BYTES = 1024 * 1024

CORE_TABLES = [
    "asset",
    "asset_exif",
    "asset_file",
    "album",
    "album_asset",
    "user",
    "shared_link",
    "asset_metadata",
    "partner",
]


# ---------------------------------------------------------------- HTTP helpers


def request(method, url, token=None, body=None, headers=None, expect=(200, 201)):
    """One HTTP call. The fork writes an interim `104 Upload Resumption Supported` straight to the socket before
    the real answer; urllib stops on it, so read the response through http.client and skip every 1xx except 101."""
    hdrs = dict(headers or {})
    if token:
        hdrs["Authorization"] = f"Bearer {token}"
    data = body
    if body is not None and not isinstance(body, (bytes, bytearray)):
        data = json.dumps(body).encode()
        hdrs.setdefault("Content-Type", "application/json")
    parts = urllib.parse.urlsplit(url)
    conn_cls = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    conn = conn_cls(parts.hostname, parts.port, timeout=60)
    path = parts.path + (f"?{parts.query}" if parts.query else "")
    try:
        conn.request(method, path, body=data, headers=hdrs)
        while True:
            # Build each response on the live socket directly: HTTPConnection.getresponse() refuses a second call
            # after any 1xx, and the final answer follows the fork's interim 104 on the same connection.
            res = http.client.HTTPResponse(conn.sock, method=method)
            res.begin()
            raw = res.read()
            status = res.status
            rh = {key: value for key, value in res.getheaders()}
            if 100 <= status < 200 and status != 101:
                continue
            break
    finally:
        conn.close()
    if expect and status not in expect:
        raise RuntimeError(f"{method} {url} -> {status}: {raw[:400]!r}")
    try:
        parsed = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        parsed = raw.decode(errors="replace")
    return status, rh, parsed


def absolute(base, url):
    """A `Location` from the upload routes is a path; join it onto the server base."""
    return urllib.parse.urljoin(base.rstrip("/") + "/", url)


def multipart(fields, files):
    boundary = "----migtest" + uuid.uuid4().hex
    out = bytearray()
    for name, value in fields.items():
        out += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode()
    for name, (filename, payload, ctype) in files.items():
        out += (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n"
            f"Content-Type: {ctype}\r\n\r\n"
        ).encode()
        out += payload + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out), f"multipart/form-data; boundary={boundary}"


# ---------------------------------------------------------------- test media


def make_png(seed, size=256):
    rnd = random.Random(seed)
    raw = b""
    for _y in range(size):
        raw += b"\x00" + bytes(rnd.getrandbits(8) for _x in range(size * 3))

    def chunk(tag, payload):
        return (
            struct.pack(">I", len(payload))
            + tag
            + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    text = chunk(b"tEXt", f"seed={seed}".encode())
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + text + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def make_mp4(seed):
    # Minimal ISO-BMFF file: ftyp + mdat. Not playable, but a valid box layout for the
    # server's format probe; thumbnail/transcode jobs will log failures for it, which is noise.
    ftyp = b"isom" + struct.pack(">I", 512) + b"isomiso2mp41"
    payload = bytes(random.Random(seed).getrandbits(8) for _ in range(4096))
    return struct.pack(">I", 8 + len(ftyp)) + b"ftyp" + ftyp + struct.pack(">I", 8 + len(payload)) + b"mdat" + payload


def sha1_b64(payload):
    import base64

    return base64.b64encode(hashlib.sha1(payload).digest()).decode()


def structured_sha1(payload):
    return f"sha=:{sha1_b64(payload)}:"


# ---------------------------------------------------------------- seed


def login(base, email, password):
    status, _h, body = request(
        "POST", f"{base}/api/auth/login", body={"email": email, "password": password}, expect=(200, 201)
    )
    return body["accessToken"]


def ensure_admin(base, email, password):
    try:
        request(
            "POST",
            f"{base}/api/auth/admin-sign-up",
            body={"email": email, "password": password, "name": "Mig Test Admin"},
            expect=(200, 201),
        )
    except RuntimeError:
        pass  # already onboarded on a reused volume
    return login(base, email, password)


def legacy_upload(base, token, payload, name, device_asset_id, created="2026-11-14T00:00:00.000Z"):
    fields = {
        "deviceAssetId": device_asset_id,
        "deviceId": "migtest-device",
        "fileCreatedAt": created,
        "fileModifiedAt": created,
        "filename": name,
    }
    ctype = "video/mp4" if name.endswith(".mp4") else "image/png"
    body, content_type = multipart(fields, {"assetData": (name, payload, ctype)})
    status, _h, asset = request(
        "POST",
        f"{base}/api/assets",
        token=token,
        body=body,
        headers={"Content-Type": content_type, "x-immich-checksum": sha1_b64(payload)},
        expect=(200, 201),
    )
    return status, asset


def rufh_headers(payload_len, name, device_asset_id, complete):
    return {
        "x-immich-asset-data": (
            f'device-asset-id="{device_asset_id}", device-id="migtest-device", filename="{name}", '
            'file-created-at="2026-11-14T00:00:00Z", file-modified-at="2026-11-14T00:00:00Z"'
        ),
        "repr-digest": structured_sha1(b""),  # replaced by caller when needed
        "upload-draft-interop-version": "6",
        "upload-length": str(payload_len),
        "upload-complete": "?1" if complete else "?0",
        "content-type": "application/octet-stream",
    }


def rufh_upload(base, token, payload, name, device_asset_id):
    hdrs = rufh_headers(len(payload), name, device_asset_id, True)
    hdrs["repr-digest"] = structured_sha1(payload)
    status, rh, body = request(
        "POST", f"{base}/api/upload", token=token, body=payload, headers=hdrs, expect=(200, 201)
    )
    return status, rh, body


def cmd_seed(args):
    base = args.url.rstrip("/")
    admin = ensure_admin(base, args.admin_email, args.admin_password)
    state = {"url": base, "adminEmail": args.admin_email, "adminPassword": args.admin_password}

    users = request("GET", f"{base}/api/admin/users", token=admin)[2]
    second = next((u for u in users if u["email"] == args.user_email), None)
    if second is None:
        second = request(
            "POST",
            f"{base}/api/admin/users",
            token=admin,
            body={"email": args.user_email, "password": args.user_password, "name": "Mig Test Two"},
        )[2]
    user_token = login(base, args.user_email, args.user_password)
    state["adminToken"] = admin
    state["userToken"] = user_token
    state["secondUserId"] = second["id"]

    rnd = random.Random(4242)
    assets = []
    for i in range(18):
        payload = make_png(i, size=96 + i)
        name = f"mig-{i:02d}.png"
        _s, asset = legacy_upload(base, admin, payload, name, f"mig-asset-{i:02d}")
        assets.append(asset["id"])
    video = make_mp4(99)
    _s, video_asset = legacy_upload(base, admin, video, "mig-video.mp4", "mig-asset-video")
    assets.append(video_asset["id"])

    still = make_png(200, size=128)
    live_video = make_mp4(201)
    _s, still_asset = legacy_upload(base, admin, still, "mig-live.png", "mig-live-still")
    _s, live_video_asset = legacy_upload(base, admin, live_video, "mig-live.mp4", "mig-live-video")
    request(
        "PUT",
        f"{base}/api/assets/{still_asset['id']}",
        token=admin,
        body={"livePhotoVideoId": live_video_asset["id"]},
    )
    assets.extend([still_asset["id"], live_video_asset["id"]])

    album = request("POST", f"{base}/api/albums", token=admin, body={"albumName": "Mig Test Album"})[2]
    request(
        "PUT",
        f"{base}/api/albums/{album['id']}/assets",
        token=admin,
        body={"ids": assets[:10]},
        expect=(200, 201),
    )
    link = request(
        "POST",
        f"{base}/api/shared-links",
        token=admin,
        body={"type": "ALBUM", "albumId": album["id"]},
    )[2]
    request(
        "POST",
        f"{base}/api/partners",
        token=admin,
        body={"sharedWithId": second["id"]},
    )

    # Second user owns a couple of assets, so the shared-link and partner checks have both sides.
    for i in range(2):
        legacy_upload(base, user_token, make_png(300 + i, size=100), f"mig-user-{i}.png", f"mig-user-asset-{i}")

    state.update(
        {
            "albumId": album["id"],
            "sharedLinkKey": link["key"],
            "assetIds": assets,
            "videoAssetId": video_asset["id"],
            "stillAssetId": still_asset["id"],
            "rnd": rnd.getrandbits(32),
        }
    )
    os.makedirs(args.outdir, exist_ok=True)
    with open(os.path.join(args.outdir, "state.json"), "w") as fh:
        json.dump(state, fh, indent=2)
    print(json.dumps({"seeded": True, "assets": len(assets) + 2, "album": album["id"]}))


def cmd_extras(args):
    """Fork-only state: one unfinished RUFH upload and one kept checksum-mismatch upload."""
    base = args.url.rstrip("/")
    state = json.load(open(os.path.join(args.outdir, "state.json")))
    token = login(base, state["adminEmail"], state["adminPassword"])

    # Unfinished upload: half the bytes, complete=false -> 201 with Location/Upload-Offset, row kept.
    # The full payload lands on disk too, so a later run can finish this upload after an upgrade.
    # It is larger than the span a server start may cut off, so that a resume can be told from a new upload.
    payload = make_png(500, size=1200)
    with open(os.path.join(args.outdir, "unfinished.bin"), "wb") as fh:
        fh.write(payload)
    half = len(payload) // 2
    hdrs = rufh_headers(len(payload), "mig-unfinished.png", "mig-unfinished", False)
    hdrs["repr-digest"] = structured_sha1(payload)
    start_status, rh, _b = request(
        "POST", f"{base}/api/upload", token=token, body=payload[:half], headers=hdrs, expect=(200, 201)
    )
    unfinished_location = absolute(base, rh.get("Location") or rh.get("location"))

    # Kept mismatch: declare digest of other bytes, send the real ones, complete with resume-recover.
    payload2 = make_png(501, size=161)
    wrong = make_png(999, size=10)
    hdrs = rufh_headers(len(payload2), "mig-mismatch.png", "mig-mismatch", True)
    hdrs["repr-digest"] = structured_sha1(wrong)
    hdrs["x-immich-upload-resume"] = "?1"
    status, rh, _b = request(
        "POST", f"{base}/api/upload", token=token, body=payload2, headers=hdrs, expect=(460,)
    )

    state.update(
        {
            "unfinishedLocation": unfinished_location,
            "unfinishedSent": half,
            "unfinishedStatus": start_status,
            "mismatchStatus": status,
        }
    )
    with open(os.path.join(args.outdir, "state.json"), "w") as fh:
        json.dump(state, fh, indent=2)
    print(json.dumps({"unfinished": unfinished_location, "mismatch_status": status}))


def cmd_resume(args):
    """Finish the upload `extras` left unfinished on the older build, after the upgrade."""
    base = args.url.rstrip("/")
    state = json.load(open(os.path.join(args.outdir, "state.json")))
    token = login(base, state["adminEmail"], state["adminPassword"])
    payload = open(os.path.join(args.outdir, "unfinished.bin"), "rb").read()
    location = state["unfinishedLocation"]
    _s, head_hdrs, _b = request(
        "HEAD", location, token=token, headers={"upload-draft-interop-version": "6"}, expect=(204,)
    )
    offset = int(head_hdrs.get("Upload-Offset", "0"))
    print(json.dumps({"offsetAfterUpgrade": offset, "declaredLength": len(payload)}))
    sent = state["unfinishedSent"]
    if not sent // ROLLBACK_BYTES * ROLLBACK_BYTES <= offset <= sent:
        raise RuntimeError(f"the server kept {offset} of the {sent} bytes it had")
    status, _h, body = request(
        "PATCH",
        location,
        token=token,
        body=payload[offset:],
        headers={
            "upload-offset": str(offset),
            "upload-draft-interop-version": "6",
            "upload-complete": "?1",
            "content-type": "application/partial-upload",
        },
        expect=(200,),
    )
    print(json.dumps({"patch": status, "assetId": body["id"]}))


def cmd_smoke(args):
    """Prove the server still takes uploads: one legacy photo, one RUFH photo, and one resume."""
    base = args.url.rstrip("/")
    state = json.load(open(os.path.join(args.outdir, "state.json")))
    token = login(base, state["adminEmail"], state["adminPassword"])
    out = {}

    nonce = uuid.uuid4().hex[:8]  # the same stack may be smoke-tested twice (before and after a rollback)
    # Vary the pixels too: identical bytes to an earlier smoke run are deduplicated and answered as a completed upload.
    seed = 600 + int(nonce[:4], 16) % 1000
    payload = make_png(seed, size=120)
    status, asset = legacy_upload(base, token, payload, f"smoke-legacy-{nonce}.png", f"smoke-legacy-{nonce}")
    out["legacy"] = {"status": status, "assetId": asset["id"]}

    payload = make_png(seed + 1, size=121)
    status, rh, body = rufh_upload(base, token, payload, f"smoke-rufh-{nonce}.png", f"smoke-rufh-{nonce}")
    out["rufh"] = {"status": status, "assetId": body["id"]}

    # Resume: start without bytes, HEAD the offset, append the rest, complete.
    payload = make_png(seed + 2, size=122)
    hdrs = rufh_headers(len(payload), f"smoke-resume-{nonce}.png", f"smoke-resume-{nonce}", False)
    hdrs["repr-digest"] = structured_sha1(payload)
    status, rh, _b = request("POST", f"{base}/api/upload", token=token, body=b"", headers=hdrs, expect=(201,))
    location = absolute(base, rh.get("Location") or rh.get("location"))
    # A HEAD needs the interop header and answers 204 with Upload-Offset.
    head_status, head_hdrs, _b = request(
        "HEAD", location, token=token, headers={"upload-draft-interop-version": "6"}, expect=(204,)
    )
    append = {
        "upload-offset": head_hdrs.get("Upload-Offset", "0"),
        "upload-draft-interop-version": "6",
        "upload-complete": "?1",
        "content-type": "application/partial-upload",
    }
    status, rh, body = request("PATCH", location, token=token, body=payload, headers=append, expect=(200,))
    out["resume"] = {"start": 201, "head": head_status, "append": status, "assetId": body["id"]}

    print(json.dumps(out, indent=2))


# ---------------------------------------------------------------- fingerprint


def psql(sql, database="immich", container=DB_CONTAINER):
    proc = subprocess.run(
        ["docker", "exec", container, "psql", "-U", "postgres", "-d", database, "-At", "-v", "ON_ERROR_STOP=1", "-c", sql],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip())
    return proc.stdout


def table_columns(table):
    # updatedAt moves on every write. The user row also carries upload accounting: the smoke test that proves each
    # tag works charges the admin user's quota and bumps that row's update counter, so between two fingerprints it
    # differs by exactly the bytes smoke uploaded. Excluded in every phase, before and after alike: the rollback
    # claim is about schema and stored data, and an accounting column must not decide it.
    skip = ["updatedAt"] + (["quotaUsageInBytes", "updateId"] if table == "user" else [])
    sql = (
        "SELECT string_agg(quote_ident(column_name), ',' ORDER BY ordinal_position) "
        "FROM information_schema.columns WHERE table_schema='public' "
        f"AND table_name='{table}' AND column_name <> ALL (ARRAY[{', '.join(repr(c) for c in skip)}])"
    )
    out = psql(sql).strip()
    return out or None


def table_pk(table):
    sql = (
        "SELECT string_agg(quote_ident(a.attname), ',' ORDER BY array_position(i.indkey, a.attnum)) "
        "FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_attribute a ON a.attrelid=c.oid "
        f"AND a.attnum = ANY(i.indkey) WHERE i.indisprimary AND c.relname='{table}'"
    )
    return psql(sql).strip()


def dump_table(table):
    cols = table_columns(table)
    if cols is None:
        return None
    pk = table_pk(table) or cols
    sql = f'COPY (SELECT {cols} FROM public."{table}" ORDER BY {pk}) TO STDOUT'
    proc = subprocess.run(
        ["docker", "exec", DB_CONTAINER, "psql", "-U", "postgres", "-d", "immich", "-q", "-c", sql],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip())
    return proc.stdout


def server_running():
    proc = subprocess.run(
        ["docker", "inspect", "-f", "{{.State.Running}}", SERVER_CONTAINER], capture_output=True, text=True
    )
    return proc.returncode == 0 and proc.stdout.strip() == "true"


def cmd_idle(args):
    """Exit 0 when the server has no job waiting, delayed or running (or is not running), 1 otherwise."""
    if not server_running():
        return 0
    base = args.url.rstrip("/")
    try:
        with open(os.path.join(args.outdir, "state.json")) as fh:
            state = json.load(fh)
        token = login(base, state["adminEmail"], state["adminPassword"])
        queues = request("GET", f"{base}/api/queues", token=token, expect=(200,))[2]
        busy = sum(q["statistics"][k] for q in queues for k in ("active", "waiting", "delayed"))
    except (OSError, KeyError, RuntimeError, ValueError, TypeError) as error:
        # The queues cannot be read (no seeded admin yet, the server is still starting, or an answer of another shape):
        # the caller falls back to waiting for unchanged tables only, as before this check existed.
        print(f"queues unknown: {error}", file=sys.stderr)
        return 0
    print(busy)
    return 0 if busy == 0 else 1


def unfinished_files():
    """Files of unfinished uploads, relative to the media folder. A server start may shorten them."""
    for table in ("rufh.asset_upload", "public.asset_upload"):
        if psql(f"SELECT to_regclass('{table}') IS NOT NULL").strip() == "t":
            paths = psql(f"SELECT path FROM {table}").split()
            return [path.removeprefix("/data/") for path in paths]
    return []


def file_hashes(folder="upload"):
    inner = f"cd /data && if [ -d {folder} ]; then find {folder} -type f -print0 | sort -z | xargs -0 -r md5sum; fi"
    if server_running():
        cmd = ["docker", "exec", SERVER_CONTAINER, "sh", "-c", inner]
    else:
        # Fingerprinting between a restore and the next boot: the server container is gone, so hash the
        # upload volume from a throwaway container built from an image already in the local store.
        image = subprocess.run(
            ["docker", "inspect", "-f", "{{.Config.Image}}", DB_CONTAINER], capture_output=True, text=True
        ).stdout.strip()
        cmd = [
            "docker", "run", "--rm", "--label", "rufh-migtest=1", "-v", f"{UPLOAD_VOLUME}:/data",
            "--entrypoint", "sh", image, "-c", inner,
        ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip())
    return proc.stdout


def cmd_fingerprint(args):
    outdir = os.path.join(args.outdir, args.phase)
    os.makedirs(outdir, exist_ok=True)
    report = {"phase": args.phase, "tables": {}, "migrations": [], "filesMd5": None, "schemaCheck": None}

    for table in CORE_TABLES:
        rows = dump_table(table)
        if rows is None:
            report["tables"][table] = {"present": False}
            continue
        with open(os.path.join(outdir, f"{table}.rows"), "w") as fh:
            fh.write(rows)
        report["tables"][table] = {
            "present": True,
            "count": rows.count("\n"),
            "md5": hashlib.md5(rows.encode()).hexdigest(),
        }

    migrations = psql("SELECT name FROM kysely_migrations ORDER BY name").strip().splitlines()
    report["migrations"] = migrations
    report["migrationCount"] = len(migrations)

    report["unfinished"] = unfinished_files()
    files = file_hashes()
    with open(os.path.join(outdir, "files.md5"), "w") as fh:
        fh.write(files)
    report["filesMd5"] = hashlib.md5(files.encode()).hexdigest()
    report["fileCount"] = len([line for line in files.splitlines() if line.strip()])
    with open(os.path.join(outdir, "partial.md5"), "w") as fh:
        fh.write(file_hashes(PARTIAL_FOLDER))

    if server_running():
        proc = subprocess.run(
            ["docker", "exec", SERVER_CONTAINER, "immich-admin", "schema-check"], capture_output=True, text=True
        )
        report["schemaCheck"] = proc.stdout + proc.stderr
        with open(os.path.join(outdir, "schema-check.txt"), "w") as fh:
            fh.write(report["schemaCheck"])

    with open(os.path.join(outdir, "fingerprint.json"), "w") as fh:
        json.dump(report, fh, indent=2)
    print(json.dumps({k: report[k] for k in ("phase", "migrationCount", "fileCount", "filesMd5")}, indent=2))


def read_md5(path, optional=False):
    if optional and not os.path.exists(path):
        return {}
    return {line.split()[1]: line.split()[0] for line in open(path) if line.strip()}


def cmd_compare(args):
    before = json.load(open(os.path.join(args.outdir, args.before, "fingerprint.json")))
    after = json.load(open(os.path.join(args.outdir, args.after, "fingerprint.json")))
    result = {"before": args.before, "after": args.after, "tables": {}, "files": {}, "migrations": {}}

    for table in CORE_TABLES:
        b = before["tables"][table]
        a = after["tables"][table]
        entry = {"presentBefore": b["present"], "presentAfter": a["present"]}
        if b["present"] and a["present"]:
            b_lines = set(open(os.path.join(args.outdir, args.before, f"{table}.rows")).read().splitlines())
            a_lines = set(open(os.path.join(args.outdir, args.after, f"{table}.rows")).read().splitlines())
            entry.update(
                {
                    "countBefore": b["count"],
                    "countAfter": a["count"],
                    "removed": len(b_lines - a_lines),
                    "changedOrRemoved": sorted(b_lines - a_lines)[:10],
                    "added": len(a_lines - b_lines),
                }
            )
        result["tables"][table] = entry

    b_files = read_md5(os.path.join(args.outdir, args.before, "files.md5"))
    a_files = read_md5(os.path.join(args.outdir, args.after, "files.md5"))
    a_partial = read_md5(os.path.join(args.outdir, args.after, "partial.md5"), optional=True)
    removed_files = sorted(set(b_files) - set(a_files))
    # An unfinished upload's file that left the upload tree counts as kept only when the same bytes are at the
    # matching path in the partials folder.
    moved = [
        path
        for path in removed_files
        if path in before["unfinished"]
        and a_partial.get(PARTIAL_FOLDER + "/" + path.removeprefix("upload/")) == b_files[path]
    ]
    result["files"] = {
        "removed": sorted(set(b_files) - set(a_files))[:10],
        "removedCount": len(set(b_files) - set(a_files)),
        "allRemoved": removed_files,
        "movedToPartialFolder": moved,
        "addedFiles": sorted(set(a_files) - set(b_files))[:20],
        "addedCount": len(set(a_files) - set(b_files)),
        "changed": sorted(
            k
            for k in set(b_files) & set(a_files)
            # Immich rewrites its .immich marker at every start.
            if b_files[k] != a_files[k] and k not in before["unfinished"] and os.path.basename(k) != ".immich"
        ),
    }
    result["migrations"] = {
        "added": sorted(set(after["migrations"]) - set(before["migrations"])),
        "removed": sorted(set(before["migrations"]) - set(after["migrations"])),
    }
    print(json.dumps(result, indent=2))
    with open(os.path.join(args.outdir, f"compare-{args.after}.json"), "w") as fh:
        json.dump(result, fh, indent=2)

    if args.verdict:
        identical = args.verdict == "identical"
        problems = []
        for table, entry in result["tables"].items():
            if not (entry["presentBefore"] and entry["presentAfter"]):
                problems.append(f"{table}: table missing")
                continue
            if entry["removed"]:
                problems.append(f"{table}: {entry['removed']} row(s) removed or changed")
            if identical and entry["added"]:
                problems.append(f"{table}: {entry['added']} row(s) added")
        allowed = set(args.removed_file) | set(moved)
        removed = [path for path in result["files"]["allRemoved"] if path not in allowed]
        if removed:
            problems.append(f"upload tree: {len(removed)} file(s) removed")
        if result["files"]["changed"]:
            problems.append(f"upload tree: {len(result['files']['changed'])} file(s) changed")
        unexpected = [name for name in result["migrations"]["removed"] if name not in MOVED_FORK_MIGRATIONS]
        if unexpected:
            problems.append(f"migrations removed: {', '.join(unexpected)}")
        if identical and result["migrations"]["added"]:
            problems.append(f"migrations added: {', '.join(result['migrations']['added'])}")
        if problems:
            print("VERDICT: FAIL - " + "; ".join(problems))
            return 3
        dropped = len(result["migrations"]["removed"])
        print(
            "VERDICT: PASS - no row, finished file or migration removed or changed"
            + (
                f" ({dropped} fork migration record(s) moved out of Immich's list, as intended)"
                if dropped
                else ""
            )
            + ("; every core table identical" if identical else "")
            + f"; {result['files']['addedCount']} file(s) added, "
            f"{sum(e.get('added', 0) for e in result['tables'].values())} row(s) added"
        )
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--outdir", default="/tmp/rufh-migtest")
    sub = parser.add_subparsers(dest="cmd", required=True)

    seed = sub.add_parser("seed")
    seed.add_argument("--url", required=True)
    seed.add_argument("--admin-email", default="mig-admin@migtest.local")
    seed.add_argument("--admin-password", default="migtest-admin-pw")
    seed.add_argument("--user-email", default="mig-two@migtest.local")
    seed.add_argument("--user-password", default="migtest-user-pw")
    seed.set_defaults(func=cmd_seed)

    extras = sub.add_parser("extras")
    extras.add_argument("--url", required=True)
    extras.set_defaults(func=cmd_extras)

    resume = sub.add_parser("resume")
    resume.add_argument("--url", required=True)
    resume.set_defaults(func=cmd_resume)

    smoke = sub.add_parser("smoke")
    smoke.add_argument("--url", required=True)
    smoke.set_defaults(func=cmd_smoke)

    idle = sub.add_parser("idle")
    idle.add_argument("--url", required=True)
    idle.set_defaults(func=cmd_idle)

    fp = sub.add_parser("fingerprint")
    fp.add_argument("--phase", required=True)
    fp.set_defaults(func=cmd_fingerprint)

    cmp_ = sub.add_parser("compare")
    cmp_.add_argument("--before", required=True)
    cmp_.add_argument("--after", required=True)
    cmp_.add_argument(
        "--verdict",
        choices=["identical", "no-loss"],
        help="exit 3 on failure: identical also rejects added rows and migrations, no-loss only rejects loss",
    )
    cmp_.add_argument("--removed-file", action="append", default=[], help="a file that is expected to be gone")
    cmp_.set_defaults(func=cmd_compare)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
