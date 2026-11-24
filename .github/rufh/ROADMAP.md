# Roadmap

> **Draft** for the owner to rewrite. No dates on purpose: each step ships when it has been tested.

## Now

- Resumable uploads for the server and the Android app, rebased onto every Immich release.
- A weekly cycle: release, a week of real use on a family server, read the logs back, fix what they show, release.
- Every release proves the way back to standard Immich before it is published.

## Next

- An iOS build. The app runs on the iOS Simulator; publishing needs its own Apple ids, and background uploads on iOS
  need more work.
- Resume for live-photo motion videos and files shared into the app when their temporary copy disappears.
- Final upload limits per user and per shared link.

## The end

When Immich merges resumable uploads, this fork retires. The release notes will then say how to move to standard
Immich (the "Leaving the fork" steps in the README already cover it), and the fork stops publishing.
