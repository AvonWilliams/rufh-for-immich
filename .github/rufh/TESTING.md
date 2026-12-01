# How it is tested

Nothing is published until every check below has passed. The server and app tests run on the commit that is released, and
the upgrade and way-back checks on the image that is released. Publishing copies that image; it is not built again.

## Checks before a release

- **Server:** formatting, lint, types, unit tests, tests against a real database, and an end-to-end upload test.
- **App:** formatting, the analyzer and the unit tests.
- **Immich's own migrations:** the check fails if the fork adds or changes one.
- **Upgrade and way back**, on throwaway servers that are seeded with photos, videos and albums, with every core table and
  every uploaded file compared before and after:

| Check | What it proves |
|---|---|
| A | Standard Immich upgrades to the fork |
| B | The previous release upgrades to this one |
| R2 | This release rolls back to the previous one by switching the image, when neither adds a migration |
| P1 | Standard Immich to the fork, back, and to the fork again, by switching the image; an unfinished upload completes |
| P2 | A pre-release build with the old table layout moves to the current one, goes to standard Immich and comes back |
| P3 | A server killed in the middle of that move loses nothing, and the next start completes it |
| P4 | Immich's documented backup and restore |
| P5 | `rufh-doctor` and `rufh-purge`; only the unfinished uploads go |
| P6 | Immich's restore from the web UI, of a fork backup and of a standard backup |

B and R2 need an earlier release, so they start with the second one. P2 and P3 start from a
pre-release build, whose table was in Immich's own schema. Those builds were never published, so P2 and P3 are run
separately before a release, and any other run skips them. The release notes say what was run and the results.

## Running the checks yourself

You need Docker, Python 3 and about 10 GB of disk:

```sh
export MIGTEST_FORK=ghcr.io/avonwilliams/immich-chunked-uploads-rufh-aw-server MIGTEST_TARGET=<release tag>
export MIGTEST_STOCK=ghcr.io/immich-app/immich-server:v3.4.2
.github/migration-check/run.sh P1
```
