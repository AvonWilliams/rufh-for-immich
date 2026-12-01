# Migration check

The scripts behind `.github/workflows/rufh-migration.yml`. They seed a throwaway Immich, record the core tables and the
upload folder, switch between images, and compare before with after. Every container, volume and network is named
`rufh-migtest*`; no other running server is touched.

- `run.sh`: the scenarios. Its header lists them and the variables it needs.
- `harness.py`: the API client and the comparison. Python standard library only.
- `static_checks.py`: checks of the migration files across releases.
- `summary.py`: turns a comparison into the table in the job summary.

For a local run, set `MIGTEST_OUT` and `MIGTEST_IMAGE_DIR` to a disk with room. `run.sh down` removes everything.
