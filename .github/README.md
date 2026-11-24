# Resumable uploads for Immich

> **Draft.** The owner rewrites this page in his own words before anything is published. Placeholders look like
> `[OWNER: ...]`.

This is an unofficial fork of [Immich](https://github.com/immich-app/immich) that adds **resumable uploads**: a large
photo or video that is cut off halfway carries on from where it stopped instead of starting again. It is not an
Immich project and is not affiliated with the Immich team.

The resumable server is the work of **mertalev**, in his pull request
[immich-app/immich#22385](https://github.com/immich-app/immich/pull/22385). His commit is the first fork commit in
this repository, under his name, re-applied onto Immich v3.4.2 with only conflicts resolved. Everything here builds on it: this fork exists to test it, repair it
and keep it rebased onto each Immich release until resumable uploads land upstream. All credit for the design and the
original implementation is his.

## Why this exists

[OWNER: your story, in your own words. The points we agreed on:]

- [OWNER: the family server, behind a Cloudflare tunnel that cuts any upload over about 100 MB, so long videos never
  arrived.]
- [OWNER: the first answer was a home-made chunked-upload fork; then you learned the Immich maintainers wanted the
  IETF resumable-upload protocol instead, and found mertalev's pull request, which had gone quiet.]
- [OWNER: so you took it, rebased it, tested it hard and fixed what you found, and you run it on your own family
  server.]
- There is no pull request from this fork to Immich. The work was written with AI assistance, and Immich does not
  accept AI-written pull requests. It is offered freely instead, with its history and tests, for mertalev or anyone
  else to pick up.

## What it adds

- **Server:** an optional set of resumable upload endpoints speaking the IETF Resumable Uploads draft
  (`application/partial-upload`). A client creates an upload, sends it in pieces and finishes it; the server keeps the
  bytes it has, so an interrupted transfer resumes from there. The existing `/api/assets` upload is unchanged and
  still serves every standard client.
- **Android app** (`immich-RUFH`): the Immich app with a resumable upload path. It installs beside the official app
  and keeps its own data. Against a server without the resumable path it uploads the normal way.

## Compatibility, both ways

- The official Immich apps, web and CLI work against this server exactly as against Immich.
- This app works against a standard Immich server, through the normal upload.

## Install

**Back up your database first.** Use Immich's documented single-database backup:

```sh
docker exec -t immich_postgres pg_dump --clean --if-exists --dbname=<DB> --username=<USER> \
  | gzip > /path/to/backup/immich-before-rufh.sql.gz
```

- **Server:** use Immich's normal Docker Compose setup, and set the server image to this fork's image for the release
  you want (`ghcr.io/<OWNER>/<REPO>-server:<tag>`). Each release is rebased onto an Immich release, and its notes say
  which.
- **App:** download the APK from the release, allow installs from that source, and install. It appears as
  immich-RUFH. Log in with your server's address and your account.

Never point two different builds at one database at the same time.

## Leaving the fork

Going back to standard Immich needs nothing special:

1. Change the server image back to the standard Immich image of the same release or newer, and restart.

That is all. The fork keeps everything of its own in a separate database schema, `rufh`, and nothing of it in Immich's
own migration list, so standard Immich starts on the same database unchanged. Your photos, videos and albums are
normal Immich data. Only uploads that were still unfinished at the switch are left behind, unused.

To remove every trace of the fork, run this **while the fork image is still running**:

```sh
docker exec immich_server immich-admin rufh-purge          # shows what it would remove
docker exec immich_server immich-admin rufh-purge --yes    # removes it
```

It deletes the unfinished uploads, their files and the `rufh` schema, and never touches finished photos or videos.
`immich-admin rufh-doctor` shows what the fork keeps, at any time.

On the app side, uninstall immich-RUFH and install the official Immich app; your library comes back from the server.

Every release is tested for all of this before it is published: standard Immich to the fork and back, a crash in the
middle of a migration, and Immich's own backup and restore.

## Known limits

- Android only for now. The iOS app builds and runs, but there is no published iOS build.
- A proxy in front of the server can still cut a long piece; the app resumes from the server's offset and sends
  smaller pieces after a cut.
- An unfinished upload holds its storage quota until it finishes, is cancelled, or is cleaned up after 72 idle hours.
- The upload limits per user and per shared link are provisional.

See the [changelog](rufh/CHANGELOG.md) and the [roadmap](rufh/ROADMAP.md).

## Reporting problems

[OWNER: decide whether issues are open. Suggested:] Open an issue in this repository, with
`immich-admin rufh-doctor` output and the app log. Please do not report problems with this fork to the Immich team.

## Licence

Immich is licensed under AGPL-3.0. This fork keeps that licence and Immich's copyright notices.
