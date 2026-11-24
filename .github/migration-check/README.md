# Migration check

The harness behind `.github/workflows/rufh-migration.yml`. It seeds a throwaway Immich on a tag of this fork,
fingerprints the core tables and the upload tree, upgrades it, rolls it back, and compares before with after.

The canonical copy lives with the notes in the workspace (`rufh-notes/migtest/`); these files are the copy CI
runs and should be kept identical to it. Nothing here talks to stack C or any other running server: every
container, volume and network is named `rufh-migtest*` and removed at the end.

- `run.sh` — orchestrator: scenarios A (stock to the tag), B (previous tag to the tag), C (exit to stock),
  R (the restore drill) and R2 (image-swap rollback).
- `harness.py` — standard-library API client and fingerprint/compare tool.
- `static_checks.py` — ORDER, migration-prefix and destructive-statement checks across released tags.
- `rufh-exit.sql` — the fork-to-stock exit script for the **old layout** (builds up to `rufh-v29`), used by scenario C. It is not needed since the fork moved to its own schema: the fork keeps its table and migration records in its own schema `rufh`, and a stock server starts on a fork database by switching the image. Scenarios P1-P4 in `run.sh` prove that (issue #193).
- `summary.py` — turns a compare report into the markdown table in the job summary.

For a local run, set `MIGTEST_OUT` and `MIGTEST_IMAGE_DIR` to a roomy disk; the image directory defaults to
`$MIGTEST_OUT/images`, which is small on a laptop. CI points both at the runner's temp directory.
