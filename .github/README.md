# Immich with chunked, resumable uploads (RUFH)

This is an unofficial fork of [Immich](https://github.com/immich-app/immich) that adds **chunked, resumable uploads**. A
large photo or video is sent in chunks, and an upload that is cut off halfway carries on from where it stopped instead of
starting again. It is not an Immich project and is not affiliated with or endorsed by the Immich team.

RUFH stands for "Resumable Uploads for HTTP", the IETF draft that the server speaks.

The resumable server is the work of **mertalev**, in pull request
[immich-app/immich#22385](https://github.com/immich-app/immich/pull/22385). That commit is the first fork commit in this
repository, under mertalev's name, re-applied onto Immich v3.4.2 with only conflicts resolved. Everything here builds on
it, and all credit for the design and the original implementation is mertalev's.

## Why this exists

A home server behind Cloudflare cannot receive an upload larger than 100 MB in one request, so long videos never arrive.
Sending the file in smaller chunks solves that, and resuming means a bad connection no longer costs the whole upload.
This fork keeps mertalev's work rebased onto Immich releases, repairs and tests it, and adds an Android app that uses it,
until resumable uploads land in Immich itself. Anyone is welcome to pick the work up.

## What it adds

- **Server:** optional resumable upload endpoints (`application/partial-upload`). A client creates an upload, sends it in
  chunks and finishes it. The server keeps the bytes it has, so an interrupted transfer resumes from there. The normal
  `/api/assets` upload is unchanged and still serves every standard client.
- **Android app** (`immich-RUFH`): the Immich app with a chunked, resumable upload path. It installs beside the official
  app and keeps its own data. Against a server without the resumable path it uploads the normal way.

## Compatibility

- The official Immich apps, web and CLI work against this server as they do against Immich.
- This app works against a standard Immich server, through the normal upload.

## Install

**Back up your database first**, with Immich's documented backup:

```sh
docker exec -t immich_postgres pg_dump --clean --if-exists --dbname=<DB_DATABASE_NAME> --username=<DB_USERNAME> \
  | gzip > /path/to/backup/immich-before-rufh.sql.gz
```

- **Server:** use Immich's normal Docker Compose setup and set the server image to
  `ghcr.io/avonwilliams/immich-chunked-uploads-rufh-aw-server:<release tag>`. Each release is based on an Immich release,
  and its notes say which. Use it on a server that runs that Immich release or an older one.
- **App:** download the APK from the [releases](https://github.com/AvonWilliams/immich-chunked-uploads-rufh-aw/releases),
  allow installs from that source, and install it. It appears as immich-RUFH. Log in with your server's address and your
  account.

Never point two different builds at one database at the same time.

## Leaving the fork

Change the server image back to the standard Immich image of the same release or newer, and restart. That is all.

The fork keeps everything of its own in a separate database schema, `rufh`, and nothing in Immich's own migration list, so
standard Immich starts on the same database. Your photos, videos and albums are normal Immich data. Only uploads that were
unfinished at the switch are left behind, unused.

To remove every trace of the fork, run this **while the fork image is still running** and no app is uploading:

```sh
docker exec immich_server immich-admin rufh-purge          # shows what it would remove
docker exec immich_server immich-admin rufh-purge --yes    # removes it
```

It deletes the unfinished uploads, their files and the `rufh` schema, and never touches finished photos or videos. Then
switch to the standard image straight away: the fork server that is still running no longer finds its table.

`immich-admin rufh-doctor` shows what the fork keeps, at any time.

In the app, uninstall immich-RUFH and install the official Immich app. Your library comes back from the server. Anything
that was not uploaded yet is still on your phone.

## How it is tested

An image is published only after the server and app tests have passed on its commit and the upgrade and way-back checks
have passed on the image itself. See [how it is tested](rufh/TESTING.md), including the checks that only apply to pre-release builds.

## Known limits

- The app is published for Android only.
- A proxy in front of the server can still cut a long chunk. The app resumes from the server's offset and sends smaller
  chunks after a cut.
- An unfinished upload holds its storage quota until it finishes, is cancelled, or is cleaned up after 72 idle hours.
- A server process handles at most 5 resumable upload requests at a time and answers "try again later" to more, so a few
  very slow uploads can hold up other people's resumable uploads. The rest of the server keeps working.
- The limits per user and per shared link are provisional.

See the [changelog](rufh/CHANGELOG.md) and the [roadmap](rufh/ROADMAP.md).

## Reporting problems

Open an issue in [this repository](https://github.com/AvonWilliams/immich-chunked-uploads-rufh-aw/issues), with the
output of `immich-admin rufh-doctor` and the app log. Remove anything private from them first, such as server addresses
and file names. Please do not report problems with this fork to the Immich team.

## Licence

Immich is licensed under AGPL-3.0. This fork keeps that licence and Immich's copyright notices.
