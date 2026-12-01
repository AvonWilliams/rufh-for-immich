#!/usr/bin/env bash
# Prints the tag of the newest release before this one, or nothing when there is none.
#
#   previous-release.sh [image]
#
# A release is a rufh-v* tag on an earlier commit. With an image name (without a tag), a tag counts only when its image
# was published: a release whose checks failed has a tag but no image, and must not block the next one.
set -euo pipefail

IMAGE=${1:-}
now=$(git log -1 --format=%ct HEAD)
while read -r tag; do
  commit=$(git rev-parse "$tag^{commit}")
  [ "$commit" != "$(git rev-parse HEAD)" ] || continue
  [ "$(git log -1 --format=%ct "$commit")" -le "$now" ] || continue
  if [ -n "$IMAGE" ] && ! out=$(docker manifest inspect "$IMAGE:$tag" 2>&1); then
    case "$out" in
      *"manifest unknown"* | *"no such manifest"* | *"name unknown"*) continue ;;
      *) echo "could not ask for $IMAGE:$tag: $out" >&2; exit 1 ;;
    esac
  fi
  echo "$tag"
  exit 0
done < <(git tag --list 'rufh-v*' --sort=-creatordate)
