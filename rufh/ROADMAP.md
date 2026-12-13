# Roadmap

This roadmap tracks what is shipping now in RUFH for Immich, what is queued next, and which improvements from
independent reviews and draft-protocol alignment are intentionally deferred for future releases. The project follows a
strict **no-dates, test-before-shipping** policy: each milestone ships only after automated and real-world checks pass.

RUFH is not meant to be a permanent competitor to Immich. Its goal is to bridge the gap for users on restrictive or
unstable networks while offering a clean, tested reference implementation — and to retire once Immich merges native
resumable uploads.

## Now (`rufh-v35`, Immich `v3.4.2`)

- Resumable RUFH uploads for the server and Android app, rebased onto official Immich releases (`v3.4.2`).
- Proxy-limit mitigations (smaller adaptive parts, offset recovery, checksum-mismatch recovery) so large uploads survive
  restrictive proxies and dropped connections.
- Hardened stop-first Docker Compose deployment wrapper (`rufh/rufh-setup.sh`) with quiesce-verified `0700`/`0600`
  atomic snapshots, digest-pinned installs, Compose dependency preflight, automatic failure recovery, clean DB
  downgrade, and opt-in `purge-partials`.
- Automated CI verification covering server, Android, migration/way-back scenarios (one of them runs the setup script on
  a real Docker Compose stack), release-doc consistency, and 78 deployment-script unit tests.

## Next

- A RUFH release for every future Immich version, so that upgrades stay supported from v3.4.2 onwards.
- A physical-iPhone-tested iOS build (complete after a physical-device run covers background uploads, iCloud Photos
  original downloads, and resume behaviour on the current `v3.4.2` codebase, with results recorded in
  [TESTING.md](TESTING.md)).
- Resume for files shared into the app when their temporary shared copy disappears.
- Final per-user and shared-link upload limits (replacing the current provisional caps).

## Deferred from independent reviews

Items raised in independent safety reviews and protocol audits that are tracked for future releases rather than shipped
in `rufh-v35`:

- **Supply-chain signing:** cosign image signatures and build provenance attestations (see
  [README.md](../README.md#improvements-from-independent-reviews)).
- **DB-preserving default uninstall:** an optional non-stripping default mode for uninstall alongside the current clean
  DB downgrade.
- **Custom post-restore media baseline and reporting:** automated comparison of disk media against restored database
  rows (currently handled via Immich's native integrity / untracked-file repair).
- **IETF RUFH draft alignment:** tighter conformance to the latest `draft-ietf-httpbis-resumable-upload` details
  documented in [UPSTREAM.md](UPSTREAM.md#how-closely-it-follows-the-rufh-draft) (104 interop version handling,
  problem-type URIs, repeating `Upload-Limit` on 413, refusing `Content-Encoding` on appends with 415, and
  `Upload-Complete: ?0` on 409/400 responses).

## The end

When Immich merges native resumable uploads, this fork retires. The final release notes and [MIGRATION.md](MIGRATION.md)
will describe how to move back to standard Immich.
