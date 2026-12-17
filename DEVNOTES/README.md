[← Project README](../README.md) · [Findings](FINDINGS.md) · [Client](CLIENT.md) · [Hardening](HARDENING.md) · [Graphs](GRAPHS.md)

# Dev notes

RUFH for Immich is an unofficial fork of Immich v3.4.2, maintained by AvonWilliams, that adds resumable uploads
(chunked uploads that resume after a dropped connection) and a mobile app. It grew from Mert's (mertalev's) pull
request [`immich-app/immich#22385`](https://github.com/immich-app/immich/pull/22385), which the fork applied to v3.4.2
and hardened through live testing and an Android client. This folder records the
problems we hit along the way, what caused each one, how we fixed it, and what we tried that did not work.

## Start here

| Document | What is in it | Who it is for |
| --- | --- | --- |
| [Findings](FINDINGS.md) | Server-side problems with resumable uploads, what went wrong, and how the fork fixed each one. | Server developers working on resumable uploads. |
| [Client](CLIENT.md) | Lessons from the fork's Android/Flutter resumable upload client: capability probing, resuming, piece sizes, retries, checksum recovery and proxy behaviour. | Developers writing a client for resumable uploads. |
| [Hardening](HARDENING.md) | Operational work: the separate `rufh` database schema, limits and quotas, admin tools, the way back to stock Immich, release gates, privacy and observability. | Self-hosting operators and reviewers of the fork's deployment and data safety. |
| [Graphs](GRAPHS.md) | Every diagram in these notes on one page, each linked to the entries it illustrates. | Anyone who wants the picture before the detail. |

## At a glance

- **Unfinished uploads are not assets.** The original code stored an in-progress upload as an ordinary Immich asset,
  so the web UI, the CLI, search and the mobile sync could all see a half-written file. The fork keeps it in its own
  `rufh.asset_upload` table and `rufh-partial` folder, and creates the Immich asset only when the whole file is
  verified. ([Findings S1](FINDINGS.md#s1-unfinished-uploads-lived-in-the-asset-table),
  [S3](FINDINGS.md#s3-unfinished-files-in-immichs-upload-folder))
- **A checksum mismatch need not cost the whole file.** On a mismatch the original code deleted the upload. The fork
  adds an opt-in recovery: it answers `460`, keeps the file, and offers `POST /api/upload/:id/truncate` so the client
  re-sends only the damaged tail, which saves re-sending a large video over a slow link.
  ([Findings S16](FINDINGS.md#s16-checksum-mismatch-at-completion))
- **Checking progress without stopping the upload.** A status request aborts the upload it asks about, so an app that
  shows progress cannot poll it. The fork adds an opt-in read-only status request, `x-rufh-peek: ?1` (`?1` is the
  structured-field way of writing true), that does not stop the transfer.
  ([Findings S14](FINDINGS.md#s14-a-status-request-aborts-the-upload-in-flight))
- **Piece size behind a proxy.** A tunnel such as Cloudflare's refuses request bodies over about 100 MB and cuts long
  requests. The fork announces the largest piece it takes (`max-append-size`, 100 MiB by default) in `Upload-Limit`,
  refuses a larger piece with `413`, and its app sends at most 85 MiB and halves the piece after a cut.
  ([Findings S10](FINDINGS.md#s10-telling-clients-the-largest-piece-to-send),
  [S25](FINDINGS.md#s25-request-timeouts-and-proxy-cuts))
- **Expiry counts from the last write.** The original cleanup rule removed an upload 72 hours after it started, even
  while it was still receiving data. The fork counts 72 idle hours from the last write.
  ([Findings S19](FINDINGS.md#s19-expiry-counts-from-the-start-not-the-last-write))
- **Quota.** The quota check and the charge were separate steps, so two uploads starting at the same moment could
  both pass the check. The fork makes them one conditional update, and adds provisional caps on unfinished uploads:
  50 uploads and 1 TiB per user (uploads the user starts and uploads guests start through their links are counted
  apart), 10 uploads and 25 GiB per shared link.
  ([Findings S5](FINDINGS.md#s5-quota-check-and-reservation-were-not-atomic),
  [S7](FINDINGS.md#s7-caps-on-unfinished-uploads))
- **Concurrency needs a bound.** The Postgres advisory lock in the original code holds one pooled database connection
  per upload request for the whole request; in testing, ten parallel upload requests stalled the whole API process
  while a database-free ping still answered. The fork limits each process to five concurrent upload requests and
  answers `503` with `Retry-After` above that.
  ([Findings S11](FINDINGS.md#s11-the-per-upload-lock-could-stall-the-whole-api),
  [Hardening H2](HARDENING.md#h2-bounding-unfinished-uploads-concurrency-and-lifetime))
- **A resumable client must resume, not restart.** The fork's Android client keeps a local row per upload with the
  server's upload id, length and checksum, resumes after a pause or app kill, streams one piece at a time with an
  exact `Content-Length`, and halves its piece size (from 85 MiB, floor 1 MiB) when a proxy cuts a request. It never
  polls `HEAD` while a `PATCH` is in flight. ([Client](CLIENT.md))

## How the pieces fit together

Graph [G1: How the fork sits beside stock Immich](GRAPHS.md#g1-how-the-fork-sits-beside-stock-immich) shows the fork's resumable upload path beside the standard Immich upload path. Every diagram in these notes is collected on the [Graphs](GRAPHS.md) page.

## How this was checked

Everything here describes the fork's `rufh-v36` release (commit `ad9ccb777c`) on Immich `v3.4.2`, and every line
number and link points at that release. Claims were checked by reading the fork's source, tests, commits and docs.
Where a claim rests on an earlier live test, or on reasoning from the code rather than direct observation, the entry
says so.

## Credit

- **Mert (mertalev)** designed and wrote the original resumable-upload server code in
  [`immich-app/immich#22385`](https://github.com/immich-app/immich/pull/22385). This work builds on that design.
- The **IETF HTTP Working Group** writes the draft protocol,
  [`draft-ietf-httpbis-resumable-upload`](https://datatracker.ietf.org/doc/draft-ietf-httpbis-resumable-upload/).
- **RUFH for Immich** is maintained by AvonWilliams at
  [`AvonWilliams/rufh-for-immich`](https://github.com/AvonWilliams/rufh-for-immich). It is unofficial and not
  affiliated with, endorsed by, or supported by the Immich project.
