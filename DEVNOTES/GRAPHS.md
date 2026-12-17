[← Dev notes](README.md) · [Findings](FINDINGS.md) · [Client](CLIENT.md) · [Hardening](HARDENING.md) · [Graphs](GRAPHS.md)

# Graphs

Every diagram in these notes, in one place. Each one says what it shows and links back to the entries it illustrates; each of those entries links here. GitHub draws the diagrams from the Mermaid text below them.

| Graph | Shows | Related entries |
| --- | --- | --- |
| [G1](#g1-how-the-fork-sits-beside-stock-immich) | How the fork sits beside stock Immich | [S1](FINDINGS.md#s1-unfinished-uploads-lived-in-the-asset-table), [S3](FINDINGS.md#s3-unfinished-files-in-immichs-upload-folder), [H1](HARDENING.md#h1-a-separate-postgresql-schema-for-the-fork), [S2](FINDINGS.md#s2-migrations-and-the-forks-own-schema) |
| [G2](#g2-one-upload-from-start-to-completion) | One upload, from start to completion | [S14](FINDINGS.md#s14-a-status-request-aborts-the-upload-in-flight), [S15](FINDINGS.md#s15-when-written-data-is-synced-to-disk), [S16](FINDINGS.md#s16-checksum-mismatch-at-completion), [S23](FINDINGS.md#s23-completion-id-only-in-the-json-body), [S24](FINDINGS.md#s24-lost-104-incomplete-start-offset-duplicate-starts), [S25](FINDINGS.md#s25-request-timeouts-and-proxy-cuts), [C8](CLIENT.md#c8-checksum-repr-digest-and-recovering-from-a-checksum-mismatch-460) |
| [G3](#g3-the-states-of-an-upload-on-the-server) | The states of an upload on the server | [S5](FINDINGS.md#s5-quota-check-and-reservation-were-not-atomic), [S16](FINDINGS.md#s16-checksum-mismatch-at-completion), [S19](FINDINGS.md#s19-expiry-counts-from-the-start-not-the-last-write), [S20](FINDINGS.md#s20-what-cleanup-does-with-an-expired-upload), [S17](FINDINGS.md#s17-stale-completion-compared-checksums-by-identity), [S18](FINDINGS.md#s18-startup-recovery) |
| [G4](#g4-how-the-app-resumes-an-upload) | How the app resumes an upload | [C3](CLIENT.md#c3-local-state-in-its-own-database-immich_rufhsqlite), [C4](CLIENT.md#c4-resuming-after-the-app-is-killed-paused-or-restarted) |
| [G5](#g5-how-the-app-chooses-resumable-or-standard-upload) | How the app chooses resumable or standard upload | [C1](CLIENT.md#c1-capability-probe-deciding-whether-a-server-supports-resumable-uploads), [C2](CLIENT.md#c2-falling-back-to-the-standard-multipart-upload-on-404-or-405) |
| [G6](#g6-install-upgrade-automatic-restore-and-the-way-back) | Install, upgrade, automatic restore and the way back | [H4](HARDENING.md#h4-rufh-setupsh-safe-compose-install-upgrade-and-rollback), [H5](HARDENING.md#h5-removing-the-fork-cleanly) |
| [G7](#g7-how-the-app-recovers-from-a-checksum-mismatch) | How the app recovers from a checksum mismatch | [C8](CLIENT.md#c8-checksum-repr-digest-and-recovering-from-a-checksum-mismatch-460), [S16](FINDINGS.md#s16-checksum-mismatch-at-completion) |

## G1. How the fork sits beside stock Immich

The diagram shows the fork's resumable upload path beside the standard Immich upload path, which the fork leaves as it is in stock v3.4.2. Everything inside the "Fork additions" group is new to the fork; the RUFH app and the reverse proxy or tunnel sit outside both groups.

```mermaid
flowchart LR
  app["RUFH app (Android, iOS experimental)"]
  proxy["Reverse proxy or tunnel"]
  stockclients["Web UI, official apps, CLI"]

  subgraph fork["Fork additions (not in stock Immich v3.4.2)"]
    endpoints["Fork Immich server: /api/upload endpoints"]
    row["rufh.asset_upload row"]
    partial["rufh-partial folder"]
    complete["Completion: verify SHA-1, move file"]
    endpoints --> row
    endpoints --> partial
    row --> complete
    partial --> complete
  end

  subgraph stock["Stock Immich v3.4.2 (unchanged)"]
    legacy["POST /api/assets"]
    upload["Immich upload folder and asset row"]
    jobs["Immich metadata, thumbnails, search"]
    legacy --> upload
    upload --> jobs
  end

  app --> proxy
  proxy --> endpoints
  stockclients --> legacy
  complete --> upload
```

**Related.** [S1](FINDINGS.md#s1-unfinished-uploads-lived-in-the-asset-table) (Unfinished uploads lived in the `asset` table), [S3](FINDINGS.md#s3-unfinished-files-in-immichs-upload-folder) (Unfinished files in Immich's upload folder), [H1](HARDENING.md#h1-a-separate-postgresql-schema-for-the-fork) (A separate PostgreSQL schema for the fork), [S2](FINDINGS.md#s2-migrations-and-the-forks-own-schema) (Migrations and the fork's own schema).

## G2. One upload, from start to completion

The diagram shows one upload in the fork, including the cut-and-resume path and the opt-in checksum recovery.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant D as Disk and DB
    C->>S: POST /api/upload (incomplete start)
    S->>D: create row, reserve quota
    S-->>C: 104 Location, Upload-Limit (may be lost by a proxy)
    C->>S: body bytes (optional first piece)
    S->>D: write, fsync, close file
    S-->>C: 201 Location, Upload-Offset
    opt client repeats the start after a lost answer
        C->>S: POST /api/upload again (same checksum)
        S-->>C: 409 Location, Upload-Offset (existing unfinished upload)
    end
    loop each piece before the last
        C->>S: PATCH /api/upload/:id (Upload-Offset, body)
        S->>D: append, fsync at 1 MiB steps, touch activity
        S-->>C: 204 Upload-Offset
    end
    Note over C,S: connection cut by proxy or idle timeout
    C->>S: HEAD /api/upload/:id (or x-rufh-peek: ?1 during append)
    S-->>C: 204 Upload-Offset = bytes on disk
    C->>S: PATCH from Upload-Offset
    C->>S: final PATCH with the last bytes, Upload-Complete: ?1 and resume opt-in
    S->>D: hash whole file, compare with the Repr-Digest sent at start
    alt checksum matches
        S->>D: move file to the upload folder
        S->>D: one transaction: create asset, delete upload row
        Note over S,D: if the transaction fails, the file is moved back to rufh-partial
        S-->>C: 200 asset id, X-Immich-Asset-Id
    else mismatch
        alt completing PATCH sent x-immich-upload-resume: ?1, server recovery on, fewer than 16 kept mismatches so far
            S-->>C: 460, Upload-Offset, Upload-Complete: ?0 (file and row kept)
            loop until the checksum matches
                C->>S: POST /api/upload/:id/truncate (target and expected offset)
                S-->>C: 204 Upload-Offset
                C->>S: PATCH the tail again in pieces (last with Upload-Complete: ?1)
                S->>D: hash whole file, compare with the Repr-Digest sent at start
                S-->>C: 200 asset id, or 460 again
            end
        else not opted in, or recovery off or past the limit
            S-->>C: 460 (file and row deleted)
        end
    end
```

**Related.** [S14](FINDINGS.md#s14-a-status-request-aborts-the-upload-in-flight) (A status request aborts the upload in flight), [S15](FINDINGS.md#s15-when-written-data-is-synced-to-disk) (When written data is synced to disk), [S16](FINDINGS.md#s16-checksum-mismatch-at-completion) (Checksum mismatch at completion), [S23](FINDINGS.md#s23-completion-id-only-in-the-json-body) (Completion id only in the JSON body), [S24](FINDINGS.md#s24-lost-104-incomplete-start-offset-duplicate-starts) (Lost 104, incomplete-start offset, duplicate starts), [S25](FINDINGS.md#s25-request-timeouts-and-proxy-cuts) (Request timeouts and proxy cuts), [C8](CLIENT.md#c8-checksum-repr-digest-and-recovering-from-a-checksum-mismatch-460) (Checksum, `repr-digest`, and recovering from a checksum mismatch (460)).

## G3. The states of an upload on the server

The state diagram shows the states an upload passes through in the fork, from creation through completion, kept mismatch, startup recovery, expiry and cleanup.

```mermaid
stateDiagram-v2
    state "Mismatch kept" as MismatchKept
    [*] --> Open: POST /api/upload creates row, reserves quota
    Open --> Open: PATCH appends a piece (204, Upload-Offset)
    Open --> Completing: PATCH or POST with Upload-Complete: ?1
    Completing --> Completed: SHA-1 matches, asset created in one transaction
    Completing --> MismatchKept: mismatch on a completing PATCH that opted in (x-immich-upload-resume: ?1)
    Completing --> Cancelled: mismatch on a completing POST, or without opt-in, or recovery off, or 16 kept mismatches already
    Completing --> Open: 400 refusal (inconsistent length or live-photo check), upload kept
    MismatchKept --> Truncated: POST /api/upload/:id/truncate (204)
    MismatchKept --> MismatchKept: empty completing PATCH, still opted in, gets the kept 460 again
    MismatchKept --> Cancelled: DELETE /api/upload/:id, or another mismatch not kept (no opt-in, recovery off, or 16 kept already)
    MismatchKept --> Stale: nightly cleanup finds no activity for 72 h (database clock), or a shared link that can no longer upload
    Truncated --> Completing: re-sent tail with Upload-Complete: ?1
    Truncated --> Open: a non-completing PATCH re-sends part of the tail
    Truncated --> Cancelled: DELETE /api/upload/:id
    Truncated --> Stale: nightly cleanup finds no activity for 72 h (database clock), or a shared link that can no longer upload
    Open --> Cancelled: DELETE /api/upload/:id
    Open --> Stale: nightly cleanup finds no activity for 72 h (database clock), or a shared link that can no longer upload
    Open --> Completed: server start finds a whole file with matching SHA-1 (finalise job)
    Open --> Cancelled: finalise job finds the file missing, an invalid live-photo video, or an unusable shared link
    Stale --> Completed: cleanup finds a whole file with matching checksum, and for a guest upload the link still takes uploads
    Stale --> Cancelled: cleanup deletes file and row, releases quota
    Completed --> [*]
    Cancelled --> [*]
```

**Related.** [S5](FINDINGS.md#s5-quota-check-and-reservation-were-not-atomic) (Quota check and reservation were not atomic), [S16](FINDINGS.md#s16-checksum-mismatch-at-completion) (Checksum mismatch at completion), [S19](FINDINGS.md#s19-expiry-counts-from-the-start-not-the-last-write) (Expiry counts from the start, not the last write), [S20](FINDINGS.md#s20-what-cleanup-does-with-an-expired-upload) (What cleanup does with an expired upload), [S17](FINDINGS.md#s17-stale-completion-compared-checksums-by-identity) (Stale completion compared checksums by identity), [S18](FINDINGS.md#s18-startup-recovery) (Startup recovery).

## G4. How the app resumes an upload

This sequence shows how the worker starts an upload and resumes it from its local database after a cut connection or after the app is killed, using the server's committed offset.

```mermaid
sequenceDiagram
  participant DB as Local database
  participant App as Upload worker
  participant Server as Server
  App->>Server: POST /api/upload (create, empty body)
  Server-->>App: 201 Location /api/upload/:id
  App->>DB: save row (upload id, size, checksum)
  App->>Server: PATCH /api/upload/:id at offset 0
  Server-->>App: 204 Upload-Offset = committed bytes
  Note over App,Server: Connection cut mid-PATCH, or app killed and restarted
  App->>DB: read saved row on the next run
  App->>App: check file size and SHA-1 against the row
  alt size or SHA-1 changed
    App->>Server: DELETE /api/upload/:id
    App->>DB: drop the row once the DELETE is confirmed
    App->>Server: POST /api/upload with the new checksum
  else unchanged
    App->>Server: HEAD /api/upload/:id
    Server-->>App: 204 Upload-Offset = committed bytes, Upload-Length, Upload-Complete
    alt Upload-Length differs from the row or offset outside it
      App->>DB: drop row and create fresh
    else Upload-Complete: ?1
      App->>DB: delete row, the upload id is the asset id
    else 404
      App->>DB: delete row and create fresh
    else resumable
      alt Upload-Offset = file size (server already holds every byte)
        App->>Server: HEAD /api/upload/:id again
        Server-->>App: 204 Upload-Offset = file size, Upload-Complete: ?0
        App->>Server: PATCH with empty body, Upload-Complete: ?1
        Server-->>App: 200 asset id (delete row), or 460 (recover as in G7)
      else
        loop remaining pieces
          App->>Server: PATCH /api/upload/:id (Upload-Offset = committed, last piece with Upload-Complete: ?1)
          Server-->>App: 204 Upload-Offset, or 200 asset id on the last piece (then delete row), or 460 (recover as in G7)
        end
      end
    end
  end
```

**Related.** [C3](CLIENT.md#c3-local-state-in-its-own-database-immich_rufhsqlite) (Local state in its own database `immich_rufh.sqlite`), [C4](CLIENT.md#c4-resuming-after-the-app-is-killed-paused-or-restarted) (Resuming after the app is killed, paused or restarted).

## G5. How the app chooses resumable or standard upload

This flowchart shows how the client chooses resumable or standard upload, including the capability probe and the fallback on 404 or 405.

```mermaid
flowchart TD
  A["App start, login or endpoint change"] --> B["OPTIONS /api/upload, 2 s timeout"]
  B --> C{"204 with Upload-Limit?"}
  C -->|"yes"| D["Cache resumable, max-append-size, resume-recover"]
  C -->|"404 or 405"| E["Cache legacy"]
  C -->|"any other answer: 5xx, timeout, redirect, no header"| F["Keep previous cached decision (legacy if none)"]
  D --> G{"Capability says resumable?"}
  E --> H["Standard multipart POST /api/assets"]
  F --> G
  G -->|"no"| H
  G -->|"yes"| I["POST /api/upload to create"]
  I -->|"201"| J["PATCH pieces, resume from status"]
  I -->|"409"| J2["HEAD the existing unfinished upload; adopt it if its length matches, else cancel and create fresh"]
  J2 --> J
  I -->|"404"| K["Fall back this item only"]
  I -->|"405"| L["Mark server legacy, fall back this item"]
  L --> H
  K --> H
  J -->|"405 on PATCH or HEAD"| M["DELETE reservation, drop row, mark legacy"]
  M --> H
```

**Related.** [C1](CLIENT.md#c1-capability-probe-deciding-whether-a-server-supports-resumable-uploads) (Capability probe: deciding whether a server supports resumable uploads), [C2](CLIENT.md#c2-falling-back-to-the-standard-multipart-upload-on-404-or-405) (Falling back to the standard multipart upload on 404 or 405).

## G6. Install, upgrade, automatic restore and the way back

The chart shows how `rufh-setup.sh` installs or upgrades on a Docker Compose host, restores automatically on failure, and returns to stock Immich.

```mermaid
flowchart TD
  A["Start: install or upgrade on a Docker Compose host"] --> B["Pre-flight checks"]
  B --> C["Resolve, pull and verify the digest-pinned image"]
  C --> D["Stop non-DB services, wait for zero DB clients"]
  D --> E["Snapshot: pg_dump, SHA-256, metadata"]
  E --> F["Write override, start stack, wait for health, verify the running image ID"]
  F -->|healthy| G["Running RUFH"]
  F -->|fails| H["Automatic restore"]
  H --> I["Stop services, end leftover DB sessions"]
  I --> J["Empty public and rufh schemas"]
  J --> K["Load dump in one transaction"]
  K --> L["Restore the snapshot's override or remove the script's, start services"]
  L --> M["Health check"]
  M -->|healthy| G2["Previous server running: RUFH, or stock Immich after a failed first install"]
  M -->|fails| Z["Script exits with an error; fix the problem or restore the snapshot by hand"]
  G --> N["downgrade / uninstall"]
  N --> O["Stop services, snapshot, then revert-to-immich.sh"]
  O --> P["Disable override, start stock Immich"]
  P -->|fails| H
  P -->|healthy| Q["Stock Immich, rufh-partial kept"]
  Q -.->|later, by hand| R["purge-partials removes unowned files"]
```

**Related.** [H4](HARDENING.md#h4-rufh-setupsh-safe-compose-install-upgrade-and-rollback) (`rufh-setup.sh`: safe Compose install, upgrade and rollback), [H5](HARDENING.md#h5-removing-the-fork-cleanly) (Removing the fork cleanly).

## G7. How the app recovers from a checksum mismatch

The chart shows what the app does when a completing `PATCH` answers 460: it checks its source file, rolls the upload back in growing steps and re-sends the tail, and restarts cleanly when the steps run out. G2 shows the same exchange from the server's side.

```mermaid
flowchart TD
  A["Completing PATCH answers 460, with or without Upload-Offset"] --> B{"File still matches the row? size and SHA-1"}
  B -->|"no"| D["DELETE the reservation; once confirmed, drop the row and create fresh with the new SHA-1 (unconfirmed: keep the row and defer)"]
  B -->|"yes"| C{"460 carried Upload-Offset? (the server kept the file)"}
  C -->|"no: deleted, or header stripped"| J["Clean restart: DELETE, then create fresh (at most 3 restarts); an unconfirmed DELETE keeps the row and defers"]
  C -->|"yes"| E["Roll back by the next tier: 64 KiB up to 256 MiB"]
  E --> F["POST /api/upload/:id/truncate (target, expected offset)"]
  F -->|"204 Upload-Offset"| G["Re-send the tail from that offset; last piece Upload-Complete: ?1"]
  F -->|"400 completed-upload"| H["Upload is an asset: delete row and return its id (a resend looks it up by checksum; none found: 400 already uploaded)"]
  G -->|"200, or 400 completed-upload"| H
  G -->|"460 again: take the server's new offset"| E
  G -->|"409 or lost reply"| K["HEAD for the server's offset; retry this tier or move to the next"]
  G -->|"resend stalls"| Q["Keep the row and the server upload; defer to the next run"]
  E -->|"all tiers spent, or truncate keeps failing"| J
```

**Related.** [C8](CLIENT.md#c8-checksum-repr-digest-and-recovering-from-a-checksum-mismatch-460) (Checksum, `repr-digest`, and recovering from a checksum mismatch (460)), [S16](FINDINGS.md#s16-checksum-mismatch-at-completion) (Checksum mismatch at completion).
