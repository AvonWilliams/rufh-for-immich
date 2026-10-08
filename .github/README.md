# Resumable uploads for Immich: what we did and why

_Draft 1, 2026-10-08. Working text, to be rewritten by hand before it goes anywhere public._

## The problem

Big videos do not upload reliably. One dropped connection and the whole file starts again from zero. Behind a Cloudflare tunnel it is worse: anything over 100 MB in one request is refused outright, so a large video can never get through at all.

There is already a pull request upstream that adds resumable uploads to the server (immich-app/immich#22385). It is good work, but it has sat unmerged for a while. So rather than build something of my own, I took that pull request, brought it up to date, tested it hard, and fixed what I found. I did not try to solve it as one big problem. I worked through it one consideration at a time, each one a small step that could be tested on its own.

## First consideration: bring it up to date

The first thing we noticed was how far behind the pull request had fallen. The main project had moved on, the pull request no longer merged cleanly, and the required checks were failing. Nothing else could be trusted until that was sorted.

So before touching anything else we moved it onto the current code, fixed the conflicts, and got the checks green again. No new behaviour, just the same work on today's foundations. We keep doing this as the main project moves, so it never drifts that far again.

The other idea was to leave it where it was and test it as written. But then every problem we found could have been a problem that only exists on old code.

## Second consideration: do not break anyone

Most people will keep using the normal app, the website and the command line tool. None of those know anything about resumable uploads. So the rule was that everything has to keep working for them, exactly as before.

It has to work the other way round too. A future app that knows about resumable uploads will meet plenty of servers that do not. So it asks the server first, and if the answer is no, it uploads the normal way.

Testing showed it did not. A half-finished upload looked like a finished photo to the older upload paths. The command line tool could even delete your local copy of a file the server only had half of.

The fix was to keep unfinished uploads in a table of their own, away from real photos, until they are complete. We looked at other ways: hiding the half-finished ones behind a filter in every query, having the old upload path delete or take over the half-finished one, or just documenting it. A separate table was the only one where nothing else in the system has to know that unfinished uploads exist.

## Third consideration: keep our work separate and easy to maintain

Other people have to review this, and somebody has to maintain it. So we change existing code only where we must, and put our own code in our own files. Every change is one small commit with a plain reason attached, and every problem is written up before it is fixed.

## Fourth consideration: get it working, nothing more

Next was getting a plain resumable upload working from start to finish on a real server. No extras, no hardening. Start an upload, cut it off, pick it up where it stopped, finish it, and check the file is byte for byte the same.

## Fifth consideration: the tunnel

Then the tunnel limits. We measured them instead of guessing. One 150 MB request is refused. A 1 GB file sent in 20 MB pieces goes through fine and arrives intact. A request that runs for about two minutes is cut. So the answer is small pieces with sensible time limits, not one long request.

## Sixth consideration: make it hard to break

Only then the hardening. What happens if the power goes out mid-upload, if two requests collide, if someone else tries to interfere with your upload, if the file is not the size it claimed to be. Each of these is its own small fix with its own test.

## Still to come

Counters and logs so an admin can see what is happening, a few settings for the tunnel case, and then the phone app.
