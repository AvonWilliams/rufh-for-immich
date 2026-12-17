[← Dev notes](README.md) · [Findings](FINDINGS.md) · [Client](CLIENT.md) · [Hardening](HARDENING.md) · [Graphs](GRAPHS.md)

# Server findings

These are the server-side problems we met while running and hardening Mert's resumable-upload code, what each one was, and how we fixed it in the fork. The original pull request was first applied on top of Immich v3.4.2 as commit [`408796f4f9`](https://github.com/AvonWilliams/rufh-for-immich/commit/408796f4f9); "the PR" below means that code. Some entries are about the fork's own earlier code; they say so. The fork keeps Immich's existing multipart upload route (`POST /api/assets`); below it is called the legacy path. The `104` is an interim HTTP response the server writes early, before the final answer, to say it accepts a resumable upload. HTTP structured fields (RFC 9651) are a standard way to put typed values in a header, such as a dictionary of `name=value` members (the fork's `X-Immich-Asset-Data` is one); in them, `?1` is the spelling of `true` and `?0` of `false`. An error's problem type is the machine-readable `type` code in its JSON body (for example `completed-upload` or `max-size-exceeded`), so a client can tell two errors apart without matching English text. A shared link is Immich's public link to a set of photos or an album; one that allows uploads lets a visitor who is not logged in (a guest) upload through it, as the link's owner. Each entry says what the thing is, what went wrong, what we did, and what we tried that did not work. Line links point at the `rufh-v36` release.

The entries are grouped by topic. The numbers are only labels.

## Summary

| # | Problem | Topic |
| --- | --- | --- |
| S1 | [Unfinished uploads lived in the `asset` table](#s1-unfinished-uploads-lived-in-the-asset-table) | Where unfinished uploads live |
| S2 | [Migrations and the fork's own schema](#s2-migrations-and-the-forks-own-schema) | Where unfinished uploads live |
| S3 | [Unfinished files in Immich's upload folder](#s3-unfinished-files-in-immichs-upload-folder) | Where unfinished uploads live |
| S4 | [Nightly quota sync erased reservations](#s4-nightly-quota-sync-erased-reservations) | Quota and size limits |
| S5 | [Quota check and reservation were not atomic](#s5-quota-check-and-reservation-were-not-atomic) | Quota and size limits |
| S6 | [Quota checked before the duplicate lookup on a restarted upload](#s6-quota-checked-before-the-duplicate-lookup-on-a-restarted-upload) | Quota and size limits |
| S7 | [Caps on unfinished uploads](#s7-caps-on-unfinished-uploads) | Quota and size limits |
| S8 | [Length checks ran after the upload was created](#s8-length-checks-ran-after-the-upload-was-created) | Quota and size limits |
| S9 | [Declared length versus actual length](#s9-declared-length-versus-actual-length) | Quota and size limits |
| S10 | [Telling clients the largest piece to send](#s10-telling-clients-the-largest-piece-to-send) | Quota and size limits |
| S11 | [The per-upload lock could stall the whole API](#s11-the-per-upload-lock-could-stall-the-whole-api) | Locks and aborts |
| S12 | [Another user's request could be cut before the owner check](#s12-another-users-request-could-be-cut-before-the-owner-check) | Locks and aborts |
| S13 | [Aborts across API processes](#s13-aborts-across-api-processes) | Locks and aborts |
| S14 | [A status request aborts the upload in flight](#s14-a-status-request-aborts-the-upload-in-flight) | Locks and aborts |
| S15 | [When written data is synced to disk](#s15-when-written-data-is-synced-to-disk) | Writing to disk, checksums, recovery and cleanup |
| S16 | [Checksum mismatch at completion](#s16-checksum-mismatch-at-completion) | Writing to disk, checksums, recovery and cleanup |
| S17 | [Stale completion compared checksums by identity](#s17-stale-completion-compared-checksums-by-identity) | Writing to disk, checksums, recovery and cleanup |
| S18 | [Startup recovery](#s18-startup-recovery) | Writing to disk, checksums, recovery and cleanup |
| S19 | [Expiry counts from the start, not the last write](#s19-expiry-counts-from-the-start-not-the-last-write) | Writing to disk, checksums, recovery and cleanup |
| S20 | [What cleanup does with an expired upload](#s20-what-cleanup-does-with-an-expired-upload) | Writing to disk, checksums, recovery and cleanup |
| S21 | [Steps after completion could fail the request with 500](#s21-steps-after-completion-could-fail-the-request-with-500) | Completing an upload |
| S22 | [Completion edge cases: missing row, retry after a lost reply](#s22-completion-edge-cases-missing-row-retry-after-a-lost-reply) | Completing an upload |
| S23 | [Completion id only in the JSON body](#s23-completion-id-only-in-the-json-body) | Completing an upload |
| S24 | [Lost 104, incomplete-start offset, duplicate starts](#s24-lost-104-incomplete-start-offset-duplicate-starts) | Protocol details and proxies |
| S25 | [Request timeouts and proxy cuts](#s25-request-timeouts-and-proxy-cuts) | Protocol details and proxies |
| S26 | [Error answers and problem types](#s26-error-answers-and-problem-types) | Protocol details and proxies |
| S27 | [Which protocol draft versions the server accepts](#s27-which-protocol-draft-versions-the-server-accepts) | Protocol details and proxies |
| S28 | [Non-ASCII filenames](#s28-non-ascii-filenames) | Protocol details and proxies |
| S29 | [OpenAPI description and CORS](#s29-openapi-description-and-cors) | Protocol details and proxies |
| S30 | [Shared-link permissions and scoping](#s30-shared-link-permissions-and-scoping) | Shared links |
| S31 | [Duplicate shared-link upload and album refresh](#s31-duplicate-shared-link-upload-and-album-refresh) | Shared links |
| S32 | [Live-photo checks at start, silent drop at completion](#s32-live-photo-checks-at-start-silent-drop-at-completion) | Live photos, visibility and metadata |
| S33 | [Visibility and hiding the live-photo video](#s33-visibility-and-hiding-the-live-photo-video) | Live photos, visibility and metadata |
| S34 | [Metadata items on the resumable start](#s34-metadata-items-on-the-resumable-start) | Live photos, visibility and metadata |
| S35 | [Upload counters and lifecycle logs](#s35-upload-counters-and-lifecycle-logs) | Logs and metrics |
| S36 | [Legacy-fallback counter](#s36-legacy-fallback-counter) | Logs and metrics |
| S37 | [Logs printed asset data](#s37-logs-printed-asset-data) | Logs and metrics |

## Where unfinished uploads live

### S1. Unfinished uploads lived in the `asset` table

**What it is.** How an unfinished upload was stored.

**The issue.** The PR stored an unfinished upload as an `asset` row with status `partial` and a file in the normal upload folder. Standard clients, the web UI, the CLI and jobs did not know `partial` existed and treated any asset row as a finished photo: uploads were reported as duplicates and the CLI could delete the local file; the web uploader skipped the file and could add the partial to an album; the sync stream sent partials to mobile apps; `/original` served the truncated file; search, statistics and the timeline showed it; the integrity report listed its file and deleting the report trashed it; a rejected start left a partial asset behind; and a re-post wrote a new file while the asset pointed at the old one.

**What we did.** Removed the `partial` status and its migration. Unfinished uploads live in the fork's own `rufh.asset_upload` table and a partials folder, and the asset row and id are created at completion in one transaction, so standard clients never see an unfinished upload and the id is unchanged.

**What didn't work.** Keeping the PR design and adding filters was rejected: a status filter cannot reach standard clients, hiding the row and answering 409 for up to 72 h leaves unchanged clients with a generic error, and letting the legacy upload replace the partial loses progress and id.

**Evidence.** Fork [0001-CreateAssetUpload.ts](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/schema/rufh-migrations/0001-CreateAssetUpload.ts), [asset-upload.service.ts:919-1068](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L919-L1068); commits [`db59788dc4`](https://github.com/AvonWilliams/rufh-for-immich/commit/db59788dc4), [`2b9c04c869`](https://github.com/AvonWilliams/rufh-for-immich/commit/2b9c04c869), [`3fc8172aed`](https://github.com/AvonWilliams/rufh-for-immich/commit/3fc8172aed).

**Graph.** [G1: How the fork sits beside stock Immich](GRAPHS.md#g1-how-the-fork-sits-beside-stock-immich)

### S2. Migrations and the fork's own schema

**What it is.** The database migration for the upload table and keeping fork data separate from Immich's schema.

**The issue.** The PR's timestamped migration lived in Immich's own migration list, so if Immich later added a migration with an earlier timestamp, installs that had already run the PR's migration refused to start. Folding it into an existing migration failed on already-migrated databases instead. The fork also had a table whose `updatedAt` trigger set an `updateId` column the table lacked, so every update failed, and a fork database could not be returned cleanly to stock Immich.

**What we did.** The fork keeps Immich's migration list stock: it removed the partial-status migration, moved its table into its own `rufh` schema with its own `rufh.rufh_migrations` track, added the `updateId` column, and added two admin commands, `rufh-doctor` (reports the fork's layout and unfinished uploads) and `rufh-purge` (removes the fork's data; see [H3](HARDENING.md#h3-rufh-doctor-and-rufh-purge)). The fork's startup also repairs databases left by earlier fork builds. Because Immich's own migration list stays stock, a stock server can start on the same database.

**What didn't work.** A separate migration in Immich's list still fails when Immich adds one with an earlier timestamp; folding into an existing migration fails on migrated databases.

**Evidence.** Fork [0001-CreateAssetUpload.ts](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/schema/rufh-migrations/0001-CreateAssetUpload.ts), [rufh-schema.ts](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/rufh-schema.ts); commits [`847ec4a2a6`](https://github.com/AvonWilliams/rufh-for-immich/commit/847ec4a2a6), [`4d93b2db9c`](https://github.com/AvonWilliams/rufh-for-immich/commit/4d93b2db9c), [`81966428ae`](https://github.com/AvonWilliams/rufh-for-immich/commit/81966428ae).

**Graph.** [G1: How the fork sits beside stock Immich](GRAPHS.md#g1-how-the-fork-sits-beside-stock-immich)

### S3. Unfinished files in Immich's upload folder

**What it is.** Where an unfinished upload's file is written.

**The issue.** The PR wrote unfinished files into Immich's normal upload folder, which the integrity check walks. The untracked-files query reported them and deleting that report could delete an unfinished file; the checksum job reported them as failures.

**What we did.** The fork first taught the integrity query about unfinished-upload paths, then moved the files out: unfinished uploads live under `<media>/rufh-partial/<user>/<xx>/<yy>/<id><ext>`, outside Immich's scanned folders. At completion the file is moved (renamed, or synced copy across filesystems) to the normal upload path before the asset row is created; startup moves files of older builds.

**What didn't work.** Teaching the integrity query about partial files was replaced by a separate folder, so stock queries and tools never meet partials.

**Evidence.** Fork [upload-path.ts:7-41](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-path.ts#L7-L41), [asset-upload-bootstrap.service.ts:91-155](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload-bootstrap.service.ts#L91-L155); commits [`1a3ee6914e`](https://github.com/AvonWilliams/rufh-for-immich/commit/1a3ee6914e), [`067fd5f02a`](https://github.com/AvonWilliams/rufh-for-immich/commit/067fd5f02a), [`67c7e4f113`](https://github.com/AvonWilliams/rufh-for-immich/commit/67c7e4f113).

**Graph.** [G1: How the fork sits beside stock Immich](GRAPHS.md#g1-how-the-fork-sits-beside-stock-immich)

## Quota and size limits

### S4. Nightly quota sync erased reservations

**What it is.** Immich's nightly job that recomputes `user.quotaUsageInBytes` (the column that records each user's used storage) from database rows.

**The issue.** The fork keeps unfinished uploads in its own `rufh.asset_upload` table (S1) and reserves their declared size in `user.quotaUsageInBytes` when they start (S5). Immich's own quota-sync query sums only the `asset`/`asset_exif` rows, so running it erased every unfinished reservation and could drive usage negative when a later cancel or cleanup subtracted the erased amount; a guest's reservation could also disappear.

**What we did.** The fork's quota sync counts the reservations of unfinished uploads from the upload table instead of erasing them.

**What didn't work.** A separate `reserved` column on the user table was rejected: it needs a migration on Immich's user table, changes to both quota guards and the user DTO, and would change the usage value clients see today. A sync racing a create can still miss one reservation, and a sync racing a release can count the released reservation once more, both only until the next sync; releasing a reservation therefore floors usage at zero.

**Evidence.** Fork commit [`cc3bc3e5d8`](https://github.com/AvonWilliams/rufh-for-immich/commit/cc3bc3e5d8).

### S5. Quota check and reservation were not atomic

**What it is.** A user's storage quota and an unfinished upload's reservation of its full declared length (the server sets aside the file's full declared size against the user's quota before any bytes arrive).

**The issue.** The PR checked the quota and then added the reservation in two steps. Two parallel starts can both pass against the same usage value even though together they exceed the quota. Reserving the full length at start is a deliberate PR design, so an abandoned upload holds quota until cleanup.

**What we did.** Kept reserve-at-start. In the create transaction the user row is locked, the unfinished row is inserted, and a conditional update adds the size to quota usage only when there is room; a failed update rolls the insert back and answers quota exceeded.

**What didn't work.** Checking quota only after receiving data, as the legacy path does, would not bound abandoned reservations.

**Evidence.** Fork [asset-upload.repository.ts:97-160](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L97-L160); commit [`3eeafe0f6b`](https://github.com/AvonWilliams/rufh-for-immich/commit/3eeafe0f6b).

**Graph.** [G3: The states of an upload on the server](GRAPHS.md#g3-the-states-of-an-upload-on-the-server)

### S6. Quota checked before the duplicate lookup on a restarted upload

**What it is.** The order of the duplicate lookup and the quota reservation at start.

**The issue.** When a client restarted an upload of a file whose unfinished row already held a reservation, and the remaining quota was smaller than the file, the quota check failed before the server looked up the existing upload. The retry was answered quota exceeded instead of being pointed at the existing upload.

**What we did.** Point a restarted upload at the existing one before asking the quota, so a client with a nearly full quota gets the existing upload's address and offset rather than a quota error.

**Evidence.** Fork [asset-upload.service.ts:156-240](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L156-L240), [asset-upload.repository.ts:97-160](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L97-L160); commit [`d6f256f6e9`](https://github.com/AvonWilliams/rufh-for-immich/commit/d6f256f6e9).

### S7. Caps on unfinished uploads

**What it is.** Limits on how many unfinished uploads and reserved bytes one caller can hold, and how a guest's upload on a shared link is charged.

**The issue.** A caller could create unbounded unfinished uploads, each reserving its declared quota length, and hold quota and disk for 72 h. A guest through a shared link that allows uploads could hold the owner's quota with uploads the owner cannot see; revoking the link did not release the reservation. A very large declared `Upload-Length` could also overflow the storage-usage arithmetic and break the owner's legacy uploads.

**What we did.** Provisional caps inside the same create transaction: 50 unfinished uploads and 1 TiB reserved per user (the owner's own and guest-origin uploads counted apart), and 10 unfinished uploads and 25 GiB per shared link. A declared length above 1 TiB is refused with 413 and problem type `max-size-exceeded` before anything is reserved. Over a cap gets 429 with its own problem type and no `Retry-After`; a guest upload is tied to its link, and cleanup releases it once the link can no longer take it. The guest reservation still counts against the owner's quota until released, kept as a documented known limit.

**What didn't work.** The 429 was first a dead end for the app. Falling back to the legacy path was rejected because the server supports RUFH, so the app now defers the item and tries it again on the next run. Dropping guest reservations from quota entirely was not done.

**Evidence.** Fork [upload-limit.ts:50-59](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-limit.ts#L50-L59), [asset-upload.repository.ts:97-160](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L97-L160), [asset-upload.service.ts:1315-1324](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1315-L1324), [:192-195](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L192-L195); commits [`7a525543d7`](https://github.com/AvonWilliams/rufh-for-immich/commit/7a525543d7), [`6f685de9e6`](https://github.com/AvonWilliams/rufh-for-immich/commit/6f685de9e6), [`11cecd813e`](https://github.com/AvonWilliams/rufh-for-immich/commit/11cecd813e), [`f278d54ffb`](https://github.com/AvonWilliams/rufh-for-immich/commit/f278d54ffb).

### S8. Length checks ran after the upload was created

**What it is.** The declared whole-file size header (`Upload-Length`) checked against the start request's `Content-Length`.

**The issue.** Mert's PR already let a completing start omit `Upload-Length` by taking it from `Content-Length`, and the fork keeps that rule. But the PR's check that the two lengths agree ran after the upload record was created and quota reserved. A start with inconsistent lengths answered 400 and left an unfinished record behind; a client retrying with the right lengths then hit that record as a duplicate and got 500.

**What we did.** Moved the length checks before creating the upload record, so a rejected start leaves nothing behind. A completing start may still omit `Upload-Length`; an incomplete start still needs it.

**Evidence.** Fork [asset-upload.dto.ts:135-163](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/dtos/asset-upload.dto.ts#L135-L163), [asset-upload.service.ts:170-186](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L170-L186); commit [`5d41098940`](https://github.com/AvonWilliams/rufh-for-immich/commit/5d41098940).

### S9. Declared length versus actual length

**What it is.** The bound on bytes appended and the check that the completed file has the declared length.

**The issue.** The PR did not stop a client sending more data than declared, and a short last piece could still complete an upload whose file was shorter than `Upload-Length`; the asset and quota would use one length while the file had another.

**What we did.** As in S8, inconsistent lengths are refused before the upload record is created. On append, reject a new offset above the stored length and reject a completing append unless the file then has exactly the declared length, keeping the upload so the client can send the right piece or cancel. The write is bounded by the stored length and the advertised max append size, and cleanup applies the same rule.

**What didn't work.** Rejecting only "more than declared" was not enough: a short file with a matching checksum could complete with the declared size and quota charge.

**Evidence.** Fork [asset-upload.service.ts:170-186](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L170-L186), [:385-405](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L385-L405), [:1165-1198](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1165-L1198); commits [`28478c5e69`](https://github.com/AvonWilliams/rufh-for-immich/commit/28478c5e69), [`b055721860`](https://github.com/AvonWilliams/rufh-for-immich/commit/b055721860), [`5d41098940`](https://github.com/AvonWilliams/rufh-for-immich/commit/5d41098940).

### S10. Telling clients the largest piece to send

**What it is.** The `Upload-Limit` response header and the largest `PATCH` or start body the server accepts.

**The issue.** The PR advertised only `min-size` and `max-age`; there was no `max-append-size`, so a client could not learn a safe piece size (for example behind a proxy with a body cap) and the server accepted any append size.

**What we did.** The fork advertises `max-append-size` (default `backup.upload.maxAppendSize` = 100 MiB) in `Upload-Limit` on the 104, the incomplete-start 201, status, `OPTIONS`, truncate and the kept-mismatch 460 answer (S16), and refuses a start or `PATCH` whose `Content-Length` exceeds it with 413 before any byte is written. A streaming guard in `pipe()` also catches a body that outgrows the limit when `Content-Length` understates it (an absent `Content-Length` is refused with 400 at header validation). The fork's app sends at most `min(85 MiB, max-append-size)`. For an upload that already exists, `max-age` in `Upload-Limit` reports what is left of its idle lifetime, counted from its last activity and floored at 0, rather than the full configured window; `OPTIONS`, a fresh start and a completed upload keep the configured value ([asset-upload.service.ts:1513-1528](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1513-L1528); commit [`abc144edc6`](https://github.com/AvonWilliams/rufh-for-immich/commit/abc144edc6)).

**What didn't work.** Before the header existed, clients had to guess piece sizes. The 100 MiB default exceeds the roughly 100 MB body cap of a proxy such as Cloudflare, so a piece can never use the full value through that edge; the app's 85 MiB cap handles it.

**Evidence.** Fork [upload-config.dto.ts:11-34](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/dtos/upload-config.dto.ts#L11-L34), [asset-upload.service.ts:178-190](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L178-L190), [:1162-1198](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1162-L1198), [:1513-1528](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1513-L1528); commits [`f0fa5aa9b7`](https://github.com/AvonWilliams/rufh-for-immich/commit/f0fa5aa9b7), [`c1896f8186`](https://github.com/AvonWilliams/rufh-for-immich/commit/c1896f8186), [`abc144edc6`](https://github.com/AvonWilliams/rufh-for-immich/commit/abc144edc6).

## Locks and aborts

### S11. The per-upload lock could stall the whole API

**What it is.** The lock that stops two requests from changing the same upload at the same time.

**The issue.** The PR took a PostgreSQL session advisory lock on a pooled connection for the whole request and needed a second connection for queries. With ten parallel upload requests (plain `HEAD`s were enough) every connection was held, and the whole API process stalled while its health check stayed green. The PR also released the lock before the write stream closed, and a request whose client closed while it waited for the lock still took the lock when it was granted, then waited forever for a body that never came and held the lock until restart. The fork's first bounded lock wait added two more faults: a lock timeout racing with `lock_timeout` could leave the lock held on a pooled connection, and lock timeouts printed full query dumps without `Retry-After`.

**What we did.** A per-process cap of 5 upload requests that hold or wait for an upload lock, with `503` and `Retry-After: 5` above it; the lock is kept until the file is flushed and closed; the wait is bounded at 10 s, and a request that closed while waiting is handled as closed once it gets the lock, so it releases it at once; after a timeout a `pg_locks` check releases the lock if this session holds it; and one warning line replaces the query dump.

**What didn't work.** Not capping stalled the API. Alternatives (run queries on the lock connection, a separate small pool, a lock-less session) were left as questions. The cap is provisional and per process; slow trickling appends can still hold all five places.

**Evidence.** Fork [upload-limit.ts:1-43](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-limit.ts#L1-L43), [asset-upload.repository.ts:518-575](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L518-L575), [upload-lock.ts](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-lock.ts); commits [`dd0574435c`](https://github.com/AvonWilliams/rufh-for-immich/commit/dd0574435c), [`b54badb9c8`](https://github.com/AvonWilliams/rufh-for-immich/commit/b54badb9c8), [`ffc5f3c04d`](https://github.com/AvonWilliams/rufh-for-immich/commit/ffc5f3c04d), [`a6f943ab40`](https://github.com/AvonWilliams/rufh-for-immich/commit/a6f943ab40), [`e170c1cc10`](https://github.com/AvonWilliams/rufh-for-immich/commit/e170c1cc10), [`65514e0c4f`](https://github.com/AvonWilliams/rufh-for-immich/commit/65514e0c4f), [`8b235b750a`](https://github.com/AvonWilliams/rufh-for-immich/commit/8b235b750a).

### S12. Another user's request could be cut before the owner check

**What it is.** What the server checks before it stops another request for the same upload: who owns the upload, and whether the other request is still receiving data. It also covers how each API process remembers which request is currently running for an upload, and two requests for the same upload arriving at the same moment.

**The issue.** In the PR a caller who knew an upload id could stop another user's running request before the owner check; finish, cancel and cleanup matched by id only. The fork's own touch (recording the upload's last activity) matched by id only too, until it was scoped.

Other abort faults: there was no stored phase, so a later request could abort a completing one; a request that closed before registration left a stale active-request entry; a failed activity-time write turned a `PATCH` that had written its bytes into a 500; and a request whose body had ended could still be aborted.

**What we did.** Check ownership before aborting or taking the lock, and limit every change to the owner and link. Stop only a request that is still receiving data. For an existing upload, register the request in the process's list before its first query and confirm it after the ownership check, and ignore requests that have already closed. Only the entry a request itself added is removed from the list, and any request that entry had replaced is put back if it is still open. Thus a request that never passes its ownership check and whose socket closes during the check cannot take the owner's running request off the list. If saving the last-activity time fails, log a warning and still answer for the bytes already on disk. Take both abort timestamps from the database clock. The faults were reproduced in unit tests, then a simulated attack was checked live against the server.

**Evidence.** Fork [upload-abort.ts](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-abort.ts), [asset-upload.service.ts:1106-1164](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1106-L1164); commits [`604e5e264d`](https://github.com/AvonWilliams/rufh-for-immich/commit/604e5e264d), [`1902d7fd8f`](https://github.com/AvonWilliams/rufh-for-immich/commit/1902d7fd8f), [`c9b12955e7`](https://github.com/AvonWilliams/rufh-for-immich/commit/c9b12955e7), [`b76e6acc7b`](https://github.com/AvonWilliams/rufh-for-immich/commit/b76e6acc7b), [`291a84dfcb`](https://github.com/AvonWilliams/rufh-for-immich/commit/291a84dfcb), [`86e9dad0cc`](https://github.com/AvonWilliams/rufh-for-immich/commit/86e9dad0cc), [`922594e800`](https://github.com/AvonWilliams/rufh-for-immich/commit/922594e800).

### S13. Aborts across API processes

**What it is.** The server-to-server event that stops a running request for the same upload on another API process.

**The issue.** The abort time arrives through the Redis adapter as a string; the PR compared it with a `Date` using `>`, which is always false, so a request held by another process was never aborted. The two times also came from different hosts' clocks.

**What we did.** Parse the string, compare in one clock, and take both times from the database clock. With two API processes on one test server, a `DELETE` on process B aborted process A's receiving request in 0.01 s and answered 204; during a completion, process B got 400 completed-upload while process A kept its 200.

**Evidence.** Fork [upload-abort.ts](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-abort.ts), [asset-upload.service.ts:1106-1115](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1106-L1115); commits [`38bd17c99a`](https://github.com/AvonWilliams/rufh-for-immich/commit/38bd17c99a), [`8eaed3bef6`](https://github.com/AvonWilliams/rufh-for-immich/commit/8eaed3bef6).

### S14. A status request aborts the upload in flight

**What it is.** `HEAD /api/upload/:id`, the status call a client uses to watch or recover an upload.

**The issue.** The status handler aborts any request in flight for the same upload and takes the per-upload lock, which a running `PATCH` holds for the whole body. A client cannot read progress during a long append without destroying it, or it waits for the append to end.

**What we did.** The fork keeps plain `HEAD` behaviour and adds an opt-in read-only form: `x-rufh-peek: ?1`, advertised as `peek=?1` in `Upload-Limit`. A peek takes no lock, aborts nothing, reads the row and the file on disk, and its `Upload-Offset` is documented as a progress reading.

**What didn't work.** A plain `HEAD` mid-`PATCH` still cuts the append. In a live check, 59 peeks during one throttled 96 MiB append all returned 204 with monotonic offsets, while a plain `HEAD` cut the append.

**Evidence.** Fork [asset-upload.service.ts:597-645](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L597-L645); commits [`98f4eced89`](https://github.com/AvonWilliams/rufh-for-immich/commit/98f4eced89), [`4db6eed914`](https://github.com/AvonWilliams/rufh-for-immich/commit/4db6eed914).

**Graph.** [G2: One upload, from start to completion](GRAPHS.md#g2-one-upload-from-start-to-completion)

## Writing to disk, checksums, recovery and cleanup

### S15. When written data is synced to disk

**What it is.** How soon uploaded bytes are guaranteed to be on disk once the server has confirmed them. The server set its write stream to flush the file to disk (`flush: true`), but Node only flushes a write stream when the stream closes.

**The issue.** The PR flushed only the completing piece, so an intermediate `Upload-Offset` could point at bytes still in the operating system's page cache. A host crash could leave the file shorter than the confirmed offset. Later, per-request `flush: true` only synced when the piece closed, so a piece still arriving could lose all of its unsynced bytes. The fork's first startup pass also rounded files down to a boundary, keeping a tail that never reached disk.

**What we did.** Every piece is flushed before close, and the append path starts an fsync whenever the written count crosses a 1 MiB boundary (`UPLOAD_SYNC_BYTES`), with at most one sync in flight. Startup no longer rounds unfinished files down; the completion checksum and client recovery handle a torn tail. The 1 MiB write buffer is passed only on resumable writes.

**What didn't work.** The startup round-down at 1 MiB, then 0.1 MiB, threw away client data (a small upload went to zero on restart) and was removed.

**Evidence.** Fork [asset-upload.service.ts:1160-1190](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1160-L1190), [upload-limit.ts:45-49](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-limit.ts#L45-L49), [asset-upload-bootstrap.service.ts:20-88](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload-bootstrap.service.ts#L20-L88); commits [`c5384edeff`](https://github.com/AvonWilliams/rufh-for-immich/commit/c5384edeff), [`7b0b49c9f9`](https://github.com/AvonWilliams/rufh-for-immich/commit/7b0b49c9f9), [`6fcaf0bcaa`](https://github.com/AvonWilliams/rufh-for-immich/commit/6fcaf0bcaa), [`9d56679e95`](https://github.com/AvonWilliams/rufh-for-immich/commit/9d56679e95).

**Graph.** [G2: One upload, from start to completion](GRAPHS.md#g2-one-upload-from-start-to-completion)

### S16. Checksum mismatch at completion

**What it is.** The whole-file SHA-1 (`Repr-Digest`) checked when the completing request ends.

**The issue.** On a mismatch the PR deleted the file and row and answered 460. For a multi-GB upload on a slow link, one corrupted tail or lost fsync cost the whole transfer. There was no way to shorten a damaged file, so keeping it would not help. Separately, once a kept mismatch existed, repeated empty completing `PATCH`es re-hashed the whole file each time.

**What we did.** Recovery is opt-in on both sides: config `backup.upload.resumeRecover` (default on) advertises `resume-recover=?1`. A completing `PATCH` with `x-immich-upload-resume: ?1` gets a 460 that keeps the file and row, with `Upload-Offset`, `Upload-Complete: ?0`, `Upload-Limit` and `Cache-Control: no-store`. `POST /api/upload/:id/truncate` shortens the file under the same lock, with the target in `Upload-Offset` and the expected offset in `x-immich-upload-expected-offset`; it answers 400 out of range, 409 when the expectation is stale and the target is below the current offset (a retry whose target already equals the current offset gets 204 after a sync), and a truncate that cuts counts as activity. To bound repeated empty completions, an in-process map remembers the file size at the last mismatch, so an empty completing `PATCH` on the unchanged file gets the kept 460 without hashing again. It also counts kept mismatches per upload across file changes, and past 16 the next mismatch removes the upload as before recovery existed. The mismatch memory is per process, so a restart costs one more hash.

**What didn't work.** Serving recovery unconditionally changes the answer for existing clients; the opt-in header keeps them compatible.

**Evidence.** Fork [asset-upload.service.ts:414-496](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L414-L496), [:526-595](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L526-L595), [:1462-1491](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1462-L1491), [upload-mismatch.ts:12-53](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-mismatch.ts#L12-L53); commits [`45b1fa9014`](https://github.com/AvonWilliams/rufh-for-immich/commit/45b1fa9014), [`fc4ff277eb`](https://github.com/AvonWilliams/rufh-for-immich/commit/fc4ff277eb), [`093199ab9c`](https://github.com/AvonWilliams/rufh-for-immich/commit/093199ab9c), [`bde6207751`](https://github.com/AvonWilliams/rufh-for-immich/commit/bde6207751), [`53dac4e7db`](https://github.com/AvonWilliams/rufh-for-immich/commit/53dac4e7db), [`200bf1e9d3`](https://github.com/AvonWilliams/rufh-for-immich/commit/200bf1e9d3), [`7283e317fb`](https://github.com/AvonWilliams/rufh-for-immich/commit/7283e317fb), [`ff9ae3abfc`](https://github.com/AvonWilliams/rufh-for-immich/commit/ff9ae3abfc), [`2fbdbf05d9`](https://github.com/AvonWilliams/rufh-for-immich/commit/2fbdbf05d9).

**Graph.** [G2: One upload, from start to completion](GRAPHS.md#g2-one-upload-from-start-to-completion) · [G3: The states of an upload on the server](GRAPHS.md#g3-the-states-of-an-upload-on-the-server) · [G7: How the app recovers from a checksum mismatch](GRAPHS.md#g7-how-the-app-recovers-from-a-checksum-mismatch)

### S17. Stale completion compared checksums by identity

**What it is.** The whole-file check the cleanup and finalise jobs run before completing an upload whose file is already at its declared size.

**The issue.** The PR compared two `Buffer` checksums with `===`, which compares object identity and was always false. Every finished-but-unfinalised upload was treated as not matching and deleted together with its asset.

**What we did.** Compare by value with `Buffer.equals`, accounting for PostgreSQL returning a `Buffer`.

**Evidence.** Fork commit [`f9dc5c26a5`](https://github.com/AvonWilliams/rufh-for-immich/commit/f9dc5c26a5).

**Graph.** [G3: The states of an upload on the server](GRAPHS.md#g3-the-states-of-an-upload-on-the-server)

### S18. Startup recovery

**What it is.** What the server does with unfinished uploads when it starts.

**The issue.** A file already at its full length but not completed after a crash waited for the 72 h cleanup instead of completing. The fork's first startup pass then could crash-loop the whole server on one bad row and left a file longer than its declared size in place. One row that could not be locked should not stop startup.

**What we did.** The startup pass runs only in the API worker before it serves requests, locks each row, re-reads it, and catches and logs per-row failures so one bad row does not stop boot. It cuts a file longer than its stored size, queues an already-whole file to a background finalise job, leaves unfinished files at their size (the checksum and recovery handle a torn tail), and moves files of the old layout.

**What didn't work.** The earlier round-down at 1 MiB, then 0.1 MiB, was removed because it threw away client data while the checksum already detects an unsynced tail.

**Evidence.** Fork [asset-upload-bootstrap.service.ts:20-88](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload-bootstrap.service.ts#L20-L88), [:91-155](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload-bootstrap.service.ts#L91-L155); commits [`aa2d9ba51f`](https://github.com/AvonWilliams/rufh-for-immich/commit/aa2d9ba51f), [`6fcaf0bcaa`](https://github.com/AvonWilliams/rufh-for-immich/commit/6fcaf0bcaa), [`67c7e4f113`](https://github.com/AvonWilliams/rufh-for-immich/commit/67c7e4f113), [`83f86275d5`](https://github.com/AvonWilliams/rufh-for-immich/commit/83f86275d5), [`bd08b27a21`](https://github.com/AvonWilliams/rufh-for-immich/commit/bd08b27a21).

**Graph.** [G3: The states of an upload on the server](GRAPHS.md#g3-the-states-of-an-upload-on-the-server)

### S19. Expiry counts from the start, not the last write

**What it is.** How the nightly cleanup decides that an unfinished upload is stale.

**The issue.** The PR's cleanup job selected uploads older than 72 h by `createdAt`; once the fork queued the job (S20), a slow multi-GB upload still receiving data was removed while live. The cutoff also used the app clock while row times came from the database clock, so clock skew could mark a live upload stale.

**What we did.** Staleness counts from the last data activity (`updatedAt`, touched on every piece including a cut-off one, and on truncate), computed in SQL with the database `now()`, and checked again inside the upload lock before removal.

**Evidence.** Fork [asset-upload.repository.ts:196-215](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L196-L215); commits [`ca570e1e30`](https://github.com/AvonWilliams/rufh-for-immich/commit/ca570e1e30), [`95dfbcf9f2`](https://github.com/AvonWilliams/rufh-for-immich/commit/95dfbcf9f2).

**Graph.** [G3: The states of an upload on the server](GRAPHS.md#g3-the-states-of-an-upload-on-the-server)

### S20. What cleanup does with an expired upload

**What it is.** What the per-upload cleanup job does with an upload it lists as stale.

**The issue.** The PR added the cleanup job and its `nightlyTasks.removeStaleUploads` setting, but nothing queued the job, so abandoned uploads kept their rows and quota reservations indefinitely. After the fork re-enabled the job, cleanup could remove an upload that was resumed after the listing; an upload completed by the job lost its shared link or album because no link was in hand; and a file that was already whole was not finalised. The PR's own cleanup also deleted the whole file on any stat or hash error, not just a missing file.

**What we did.** The job re-reads the upload inside the lock and re-checks staleness on the database clock; a file whose size equals the stored `Upload-Length` and whose checksum matches is completed rather than deleted; the job reads the link that started the upload and completes only through a link that can still take it (a revoked or expired link cancels and releases the reservation); a transient stat/hash error skips the upload and the next nightly run retries.

**Evidence.** Fork [asset-upload.service.ts:690-798](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L690-L798), [asset-upload.repository.ts:196-265](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L196-L265); commits [`ab05d1bf8e`](https://github.com/AvonWilliams/rufh-for-immich/commit/ab05d1bf8e), [`e1ffc9ad69`](https://github.com/AvonWilliams/rufh-for-immich/commit/e1ffc9ad69), [`8d5f4907f3`](https://github.com/AvonWilliams/rufh-for-immich/commit/8d5f4907f3), [`cc7730d8ba`](https://github.com/AvonWilliams/rufh-for-immich/commit/cc7730d8ba).

**Graph.** [G3: The states of an upload on the server](GRAPHS.md#g3-the-states-of-an-upload-on-the-server)

## Completing an upload

### S21. Steps after completion could fail the request with 500

**What it is.** The steps the server runs just after an upload is saved as a finished photo: setting the file's time, queueing metadata extraction, and telling other parts of Immich that a photo was created or hidden or that an album changed (`AssetCreate`, `AssetHide`, `AlbumUpdate`).

**The issue.** The PR queued the metadata job after the `AssetCreate` event, so a crash between them lost the job, and one `try/catch` covered setting the file time and the `AssetCreate` event, with the queue call outside it: a failure in one could skip the other, and a queue failure could answer 500 after the asset was committed, making the client re-upload a stored photo.

**What we did.** Set the file time before queueing, queue the metadata job before the `AssetCreate` event, and run each announcement (and the metadata upsert) in its own helper that logs the failure and carries on; setting the file time and queueing the job retry twice. A queue failure after the commit logs and continues instead of answering 500.

**Evidence.** Fork [asset-upload.service.ts:1017-1068](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1017-L1068); commits [`69e991919e`](https://github.com/AvonWilliams/rufh-for-immich/commit/69e991919e), [`aaac8e0f08`](https://github.com/AvonWilliams/rufh-for-immich/commit/aaac8e0f08), [`100b72a7ff`](https://github.com/AvonWilliams/rufh-for-immich/commit/100b72a7ff).

### S22. Completion edge cases: missing row, retry after a lost reply

**What it is.** Completing a `PATCH` or `POST` when the upload row has changed or the reply was lost.

**The issue.** The PR answered a false 200 when the row was gone at completion; a duplicate final `PATCH` was answered `completed-upload`, which the client reported as success under the upload's id, an id with no asset behind it; a resumable start of a file whose asset is in the trash is answered `completed-upload` for as long as the asset stays in the trash, and for about 70–80 ms after a force delete, until the delete job removes the row; and a completion retried after a lost commit reply could fail or move or delete the photo's file.

**What we did.** Answer already-completed, not a false 200, when the upload row is gone at completion; for a request naming an upload that is gone, answer completed-upload only when the asset exists with that id and 404 otherwise (on `completed-upload` the client looks the asset up by checksum with bulk-upload-check); check the completed asset by id, owner and final path; and keep the file when a retry finds the asset already committed.

**What didn't work.** Nothing was tried for the trash case on start, which remains open.

**Evidence.** Fork [asset-upload.service.ts:919-1005](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L919-L1005), [:1356-1441](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1356-L1441); commits [`b8f3eb7187`](https://github.com/AvonWilliams/rufh-for-immich/commit/b8f3eb7187), [`b2e4d02384`](https://github.com/AvonWilliams/rufh-for-immich/commit/b2e4d02384), [`f5085306f3`](https://github.com/AvonWilliams/rufh-for-immich/commit/f5085306f3).

### S23. Completion id only in the JSON body

**What it is.** The 200 answer to the completing request.

**The issue.** A client that could not, or would rather not, parse the JSON body had no way to learn the created asset's id; the SDK's JSON-only assumption also made the body awkward.

**What we did.** Added an `X-Immich-Asset-Id` response header on the 200 completion answers (whole-file start and final `PATCH`).

**Evidence.** Fork [asset-upload.service.ts:335](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L335), [:496](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L496); commit [`4b3ad56925`](https://github.com/AvonWilliams/rufh-for-immich/commit/4b3ad56925).

**Graph.** [G2: One upload, from start to completion](GRAPHS.md#g2-one-upload-from-start-to-completion)

## Protocol details and proxies

### S24. Lost 104, incomplete-start offset, duplicate starts

**What it is.** How a client learns the upload's address when the 104 interim response is lost, the offset reported by an incomplete start, and a second start for the same file.

**The issue.** The 104 is written directly to the socket and does not pass every proxy (measured: it did not pass a tunnel), so a client learns `Location` only from a later answer. An incomplete start that wrote its body answered without an `Upload-Offset` header (so a client took 0) even though bytes were written, so resuming from it rewrote them. A duplicate start hit the unique constraint and returned 500 "Incomplete asset already exists" without `Location`, and a race where the conflicting row vanished caused another 500.

**What we did.** The incomplete start reports the real committed offset. A duplicate start answers 409 with `Location` and the current `Upload-Offset` (problem type `incomplete-upload`), using the same contract for a whole-file re-POST; the create is retried when the conflicting row is gone; the expected unique violation is not dumped to the log; and a guest colliding with an upload its link cannot see gets a 409 without the address or offset.

**What didn't work.** Keeping the 104 as the only way to learn the address failed behind a proxy; nothing on the server can force a proxy to forward a 104.

**Evidence.** Fork [asset-upload.service.ts:156-260](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L156-L260), [:1395-1439](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1395-L1439), [:839-914](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L839-L914), [upload-database.ts:10-14](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-database.ts#L10-L14); commits [`0e46327846`](https://github.com/AvonWilliams/rufh-for-immich/commit/0e46327846), [`6ea407aa0e`](https://github.com/AvonWilliams/rufh-for-immich/commit/6ea407aa0e), [`4af0cb2074`](https://github.com/AvonWilliams/rufh-for-immich/commit/4af0cb2074), [`c5fd1ccc1c`](https://github.com/AvonWilliams/rufh-for-immich/commit/c5fd1ccc1c).

**Graph.** [G2: One upload, from start to completion](GRAPHS.md#g2-one-upload-from-start-to-completion)

### S25. Request timeouts and proxy cuts

**What it is.** HTTP timers on resumable routes, and how the protocol behaves behind a reverse proxy or CDN edge (measured through a tunnel).

**The issue.** The PR set a hard-coded 30 s socket timeout on its start, append, cancel and status routes. Nothing goes over the socket while the server hashes a multi-GB file, so the timer can close the completing connection though the upload completes (inferred from how the timeout works; a 35 s freeze on a test server did not reproduce a lost answer). Measured at the edge: a request over about 100 MB is rejected with 413 before reaching the origin; a request that keeps sending is cut at about 100–130 s (128 s in the measured runs) and a stalled one at about 15 s; a chunked body without `Content-Length` reaches the server and gets 400; and the 104 does not pass.

**What we did.** Added an admin idle timeout (`backup.upload.requestIdleTimeoutMs`, default 30 s) armed only while the body arrives and cleared when it ends, so a completing request is never killed. A first version also added an 85 s whole-body ceiling, later removed. The request timer is armed on the two routes that receive a body (the start and the append) and cleared when the body ends or the request closes; `HEAD`, `DELETE` and truncate do not arm it. Received bytes stay on disk, so a cut leaves a resumable offset, and the duplicate-start 409 recovers a client that lost the 104.

**What didn't work.** The server's 85 s ceiling cut slow-but-alive pieces (an 85 MiB piece below about 8.4 Mbit/s failed) while the edge already cuts near 128 s, so it was removed.

**Evidence.** Fork [upload-timer.ts:1-36](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-timer.ts#L1-L36), [asset-upload.service.ts:270-310](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L270-L310); commits [`e676153488`](https://github.com/AvonWilliams/rufh-for-immich/commit/e676153488), [`3c45b182cb`](https://github.com/AvonWilliams/rufh-for-immich/commit/3c45b182cb), [`4dcbc3eb98`](https://github.com/AvonWilliams/rufh-for-immich/commit/4dcbc3eb98), [`7e1c900be5`](https://github.com/AvonWilliams/rufh-for-immich/commit/7e1c900be5).

**Graph.** [G2: One upload, from start to completion](GRAPHS.md#g2-one-upload-from-start-to-completion)

### S26. Error answers and problem types

**What it is.** The error status codes and bodies of the resumable routes.

**The issue.** The PR's refusals were inconsistent: an over-quota start carried no problem `type`, so a client could only compare the English message; a `Content-Encoding` append was not refused with 415; and several 400/409 answers lacked `Upload-Complete: ?0` where the draft recommends it.

**What we did.** The fork answers the PR's protocol refusals with problem bodies that carry a `type` (keeping the legacy `message` in the quota refusal body for compatibility); adds distinct types for the unfinished-upload cap, duplicate creation and out-of-range truncate (the `completed-upload` type was already in the PR); the checksum mismatch keeps its own 460 status with a plain-text body; sends `Upload-Complete: ?0` on the PATCH offset-mismatch 409 (for drafts above 3; a version-3 request carries `Upload-Incomplete: ?1`) and on the kept-mismatch 460 (the truncate 409 and duplicate-start 409 do not carry it); and declares the truncate route's answers and errors on the controller. A 400 for a bad or missing header or an unsupported file type, the live-photo 400s, a 404 and a 500 keep the server's usual `message` body without a `type`.

**Still open.** Three conformance gaps remain, documented as known differences: an append that carries `Content-Encoding` is not refused with 415; a 413 does not repeat `Upload-Limit`; and a 400 for inconsistent lengths on a start, or for a missing or invalid header, does not carry `Upload-Complete: ?0`, which the draft recommends. None was changed in `rufh-v36`.

**Evidence.** Fork [asset-upload.service.ts:1266-1324](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1266-L1324), [:1356-1500](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1356-L1500); commits [`5a66d9ef53`](https://github.com/AvonWilliams/rufh-for-immich/commit/5a66d9ef53), [`53dac4e7db`](https://github.com/AvonWilliams/rufh-for-immich/commit/53dac4e7db).

### S27. Which protocol draft versions the server accepts

**What it is.** The version number clients and the server exchange to agree which draft of the resumable-upload protocol they speak (`Upload-Draft-Interop-Version`), and the early `104` reply that tells a client it may resume.

**The issue.** The draft says a server should send a 104 only for an interop version it implements. The PR accepted any integer of 3 or more and echoed it back, promising behaviour it does not implement, and its version constant was never used. The fork documents drafts 3–8, but still echoes later versions as a known difference; its own problem-type URLs point at the IANA registry without registration.

**What we did.** The fork documents drafts 3–8, uses versions 3 and 8 in e2e tests, and answers `OPTIONS` with 200 when an interop version is present and 204 for a bare probe. `MAX_RUFH_INTEROP_VERSION = 8` was already in the PR and is still unused. The 104 is written only to HTTP/1.1 and newer requests, so an HTTP/1.0 client receives only the final answer ([asset-upload.service.ts:1244-1263](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1244-L1263); commit [`632b4ed2b0`](https://github.com/AvonWilliams/rufh-for-immich/commit/632b4ed2b0)).

**Still open.** The server still accepts and echoes interop versions above the documented range, and its problem-type URLs point at the IANA registry without registration; both stay documented as known differences for a later release.

**Evidence.** Fork [asset-upload.service.ts:48](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L48), [:1244-1265](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1244-L1265), [asset-upload.dto.ts:135-163](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/dtos/asset-upload.dto.ts#L135-L163), [UPSTREAM.md](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/rufh/UPSTREAM.md); commit [`a3b8fa366f`](https://github.com/AvonWilliams/rufh-for-immich/commit/a3b8fa366f).

### S28. Non-ASCII filenames

**What it is.** The `filename` member of the `X-Immich-Asset-Data` request header.

**The issue.** A raw non-ASCII filename made the structured header fail to parse, so the start was refused with 400. Once the client percent-encoded non-ASCII filenames to keep the header ASCII, the server did not decode them and stored the encoded form (for example `photo_%C3%A9t%C3%A9.jpg`) as the asset's filename.

**What we did.** Percent-decode the filename after structured-field parsing, falling back to the raw value on malformed input so a literal `%` still round-trips; non-ASCII names work and the stored asset keeps the decoded name.

**What didn't work.** Asking clients to send a display string or escaped ASCII did not help clients that percent-encode; server-side decoding was the compatibility fix.

**Evidence.** Fork [asset-upload.dto.ts:72-82](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/dtos/asset-upload.dto.ts#L72-L82); commit [`14e61a377f`](https://github.com/AvonWilliams/rufh-for-immich/commit/14e61a377f).

### S29. OpenAPI description and CORS

**What it is.** The generated API description, the TypeScript SDK and browser cross-origin reads (CORS): whether a browser on another site may read the upload's response headers.

**The issue.** The PR's OpenAPI entries did not describe the request body, the real status codes or response headers; the generated SDK sent no body and accepted only 200, so it could not upload bytes and treated 201/204 as errors. The server also did not expose the upload headers via `Access-Control-Expose-Headers` and did not answer `OPTIONS` on an upload id, so a cross-origin browser client could not read the headers and its preflight failed.

**What we did.** Described every route, status and header with Swagger decorators, then excluded the controller from the OpenAPI spec and generated SDKs (commit [`aba73f5f84`](https://github.com/AvonWilliams/rufh-for-immich/commit/aba73f5f84)): the upload routes and `UploadOkDto` are absent from both, and the only differences from stock Immich's spec and SDK are the fork's own config fields and job names; the app and tests send their own requests. In development mode, where Immich enables CORS, the fork adds the upload headers to `Access-Control-Expose-Headers` (production CORS stays off, as in stock Immich); it also answers the preflight for `/api/upload/:id` and the truncate route.

**What didn't work.** Before excluding the routes from the spec, the fork kept them described and changed the generated SDK's shared response wrapper to accept the upload start's empty 201 answer; the exception applied to every route, added tests, a package script and a CI job to the upstream SDK package, and went beyond the pull request's scope, so it was reverted (commits [`14a7ad9373`](https://github.com/AvonWilliams/rufh-for-immich/commit/14a7ad9373), [`d328f1c8c2`](https://github.com/AvonWilliams/rufh-for-immich/commit/d328f1c8c2)). Publishing these routes in Immich's OpenAPI spec would add them to the generated SDKs, which the fork keeps as close to Immich's as its config fields allow; minor inaccuracies in the decorators remain open.

**Evidence.** Fork [asset-upload.controller.ts:112](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/controllers/asset-upload.controller.ts#L112), [app.common.ts:65](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/app.common.ts#L65); commits [`714be697fe`](https://github.com/AvonWilliams/rufh-for-immich/commit/714be697fe), [`a37ab476d7`](https://github.com/AvonWilliams/rufh-for-immich/commit/a37ab476d7).

## Shared links

### S30. Shared-link permissions and scoping

**What it is.** Shared-link access to the resumable routes and to unfinished uploads.

**The issue.** The PR's controllers accepted shared-link auth but did not enforce the upload permission at the service level, so a view-only link could start, resume, cancel and query resumable uploads. A shared link acted as the link owner and could reach any unfinished upload of that owner, not only the ones the link started. And an upload started through a link did not record which link started it, so a later job completion landed in the owner's timeline instead of the album and a guest could collide with owner uploads.

**What we did.** `requireUploadAccess` on every resumable route and the shared-link route test updated; recorded `sharedLinkId` and `startedByLink` on the row (the foreign key sets the id to null on link deletion while the boolean keeps guest origin); filtered lookups by link; gave a guest a hidden conflict when colliding with an upload its link cannot see; and made a job completion read the link and complete only through a link that can still take it.

**What didn't work.** Storing the link id was first left as a question; it was added because job completion and guest scoping needed it.

**Evidence.** Fork [asset-upload.service.ts:158](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L158), [asset-upload.repository.ts:174-194](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L174-L194); commits [`2fe8cf6e1d`](https://github.com/AvonWilliams/rufh-for-immich/commit/2fe8cf6e1d), [`158dcf541c`](https://github.com/AvonWilliams/rufh-for-immich/commit/158dcf541c), [`b53b85383a`](https://github.com/AvonWilliams/rufh-for-immich/commit/b53b85383a), [`c40a52de73`](https://github.com/AvonWilliams/rufh-for-immich/commit/c40a52de73), [`ec4ea51e6a`](https://github.com/AvonWilliams/rufh-for-immich/commit/ec4ea51e6a), [`e890819d17`](https://github.com/AvonWilliams/rufh-for-immich/commit/e890819d17).

### S31. Duplicate shared-link upload and album refresh

**What it is.** A resumable upload completing into a shared link's album: a new asset, or a duplicate found at completion.

**The issue.** A duplicate uploaded through a shared link was not added to the link or its album, unlike the legacy path, and a completion into a link's album emitted no `AlbumUpdate`, so other clients did not refresh.

**What we did.** Add a duplicate shared-link upload found at completion (its checksum checked against the received bytes) to the link and its album, and emit `AlbumUpdate` on completion into an album shared link. A duplicate detected at the start is deliberately not linked, because that relies only on the checksum the client declares.

**Evidence.** Fork [asset-upload.service.ts:983-998](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L983-L998), [:1047-1058](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1047-L1058), [:1326-1355](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1326-L1355); commits [`21b37455ea`](https://github.com/AvonWilliams/rufh-for-immich/commit/21b37455ea), [`e8ce127f40`](https://github.com/AvonWilliams/rufh-for-immich/commit/e8ce127f40).

## Live photos, visibility and metadata

### S32. Live-photo checks at start, silent drop at completion

**What it is.** Linking a live photo's still to its motion video (`livePhotoVideoId`).

**The issue.** The PR's live-photo completion did not apply the access rules the legacy upload applies: a guest could link and play an owner's video outside the link, or one in the owner's locked folder (a private folder only the owner can open). A missing, foreign or non-video motion asset was silently dropped, completing the still unlinked.

**What we did.** Check live-photo access at the start of a resumable upload, as the legacy upload does, including the link-owner path for a guest; at completion check the motion link again for a guest upload, refuse an unusable motion link with 400 and keep the upload; hide the motion video at completion.

**What didn't work.** Checking only at completion was too late. A still completed before its video can never link on either path, so the fork's app sends the video first ([foreground_upload.service.dart:368](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/mobile/lib/services/foreground_upload.service.dart#L368)); the resumable start does not enforce the order for other clients.

**Evidence.** Fork [asset-upload.service.ts:820-830](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L820-L830), [:926-949](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L926-L949), [:1370-1393](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1370-L1393), hiding the motion video [asset-upload.repository.ts:286-302](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L286-L302); commits [`46752869e0`](https://github.com/AvonWilliams/rufh-for-immich/commit/46752869e0), [`ae73702229`](https://github.com/AvonWilliams/rufh-for-immich/commit/ae73702229).

### S33. Visibility and hiding the live-photo video

**What it is.** Asset visibility on creation, and a live-photo motion video that must stay hidden until linked.

**The issue.** The resumable start had no visibility member, so a motion video created through the resumable path was visible on the timeline until its still completed.

**What we did.** Added an optional `visibility` member to the asset data so a motion video can be created hidden, and hide a live photo's video like the standard upload does at completion.

**What didn't work.** Relying only on completion-time hiding left the video visible while the still was in flight.

**Evidence.** Fork [asset-upload.dto.ts:62-65](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/dtos/asset-upload.dto.ts#L62-L65), [asset-upload.repository.ts:286-302](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L286-L302), [asset-upload.service.ts:1052-1055](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1052-L1055); commits [`c2202e3dcc`](https://github.com/AvonWilliams/rufh-for-immich/commit/c2202e3dcc), [`67f9435e95`](https://github.com/AvonWilliams/rufh-for-immich/commit/67f9435e95).

### S34. Metadata items on the resumable start

**What it is.** The metadata items the legacy upload carries in its multipart `metadata` field (for example the original creation time and iCloud ID from an iPhone photo, carried as `mobile-app` fields `iCloudId`, `createdAt`, `adjustmentTime`).

**The issue.** The resumable start's `x-immich-asset-data` had no place for metadata, so an iOS photo uploaded through the resumable path lost its metadata items — a regression against the existing client.

**What we did.** Added an optional `metadata` member to `X-Immich-Asset-Data`: a JSON array inside one RFC 9651 string member, validated with the legacy item schema and capped at 50 items and 4096 bytes; malformed input, including raw non-ASCII, answers 400. It is stored on the unfinished row and written at completion with the legacy upsert; a client `mobile-app` item wins over the one derived from `iCloudId`.

**What didn't work.** A nested object is impossible in a structured dictionary (RFC 9651 has no object type). A separate header or setting metadata after upload were raised as questions.

**Evidence.** Fork [asset-upload.dto.ts:19-70](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/dtos/asset-upload.dto.ts#L19-L70), [asset-upload.service.ts:1015-1028](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1015-L1028), [asset-upload.repository.ts:331-337](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/asset-upload.repository.ts#L331-L337); commit [`32d62801c8`](https://github.com/AvonWilliams/rufh-for-immich/commit/32d62801c8).

## Logs and metrics

### S35. Upload counters and lifecycle logs

**What it is.** The log lines and metrics (Prometheus counters) that show what the resumable upload path is doing.

**The issue.** The PR had no counters and few log lines; telemetry was off by default and the health check only pinged a database-free route, so the path had no monitoring. An early per-process partial-bytes gauge drifted between the API and microservices exporters. An already-completed answer was also counted as an ordinary failure.

**What we did.** Added info-level lifecycle lines and counters for started, completed, bytes received, resumes, round-downs, checksum failures and cutoffs; a failure counter with a reason attribute (quota, too many unfinished, too large, already completed and others); and a legacy-fallback counter. The partial-bytes gauge was removed and tests assert it is not exported.

**What didn't work.** The gauge could not be made process-independent without a shared store, so removing it was chosen over a drifting number.

**Evidence.** Fork [upload-telemetry.repository.ts](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/repositories/upload-telemetry.repository.ts), [asset-upload.service.ts:874](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L874), [:1008](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1008), [:1080](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L1080); commits [`0bc4570b82`](https://github.com/AvonWilliams/rufh-for-immich/commit/0bc4570b82), [`632b4ed2b0`](https://github.com/AvonWilliams/rufh-for-immich/commit/632b4ed2b0), [`9d9329ddbf`](https://github.com/AvonWilliams/rufh-for-immich/commit/9d9329ddbf), [`8597fc3e13`](https://github.com/AvonWilliams/rufh-for-immich/commit/8597fc3e13).

### S36. Legacy-fallback counter

**What it is.** A way for the server to see when a client gave up on the resumable path and used the legacy upload route.

**The issue.** The app falls back to the legacy upload path on a 404 or 405 from the resumable create (and a 405 from append or status). The server had no record of how often, so a server whose resumable path failed silently looked healthy.

**What we did.** Added an optional `x-immich-upload-fallback: <reason>` header on legacy `POST /api/assets`; the app sends only `not-supported`. The server accepts four reasons (`not-supported`, `refused`, `error`, `too-many-unfinished`) and counts any other value as `other`, with a metric and one log line per counted request; it skips requests that authentication rejected.

**Evidence.** Fork [upload-fallback.ts](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-fallback.ts), [upload-app.ts:24-33](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/utils/upload-app.ts#L24-L33); commit [`0050925736`](https://github.com/AvonWilliams/rufh-for-immich/commit/0050925736).

### S37. Logs printed asset data

**What it is.** Info-level logging on the resumable routes.

**The issue.** The fork's lifecycle logging printed the asset data — file name, photo dates, device identifiers, visibility — at the default log level, so server logs held personal photo details.

**What we did.** Log only `userId`, `size`, `contentLength`, `uploadComplete` and `version` at info level on start; the asset data is not logged at default level.

**What didn't work.** The PR already logged the whole start request at verbose level; the fork's info-level lifecycle line (commit [`0bc4570b82`](https://github.com/AvonWilliams/rufh-for-immich/commit/0bc4570b82)) raised the same data to the default log level. The pre-release check on the v36 release candidate caught it and the line was cut back to user id, sizes and protocol version.

**Evidence.** Fork [asset-upload.service.ts:161-166](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v36/server/src/services/asset-upload.service.ts#L161-L166); commit [`a602986bf7`](https://github.com/AvonWilliams/rufh-for-immich/commit/a602986bf7).

## Open items

These were still open in the fork after `rufh-v36`; the issue numbers live in the private tracker, so they are described here:

- Slow trickling appends can hold every upload-lock place on a process (related to S11).
- A media-location change does not move the paths of unfinished uploads.
- Small inaccuracies in the upload API description and the dev CORS header list.
- A 400 for inconsistent lengths on a start, or for a missing or invalid header, does not carry `Upload-Complete: ?0` (S26).
- A resumable start of a file whose asset is in the trash is answered `completed-upload` until the asset leaves the trash, and briefly after a force delete (S22).
- A guest's reservation through a shared link that allows uploads counts against the owner's quota until released (S7).
- A `HEAD` immediately after a cut `PATCH` can report an offset the cut request then advances; a client should `HEAD` again after a 409.
- Items in stock Immich itself, seen on the v3.4.2 base: Prometheus metrics answered 400 (an Immich bug), and `sql-tools` reported false enum schema drift after analyse.
