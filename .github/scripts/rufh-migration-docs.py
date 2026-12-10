#!/usr/bin/env python3
"""Checks the migration documentation that every release must carry.

RUFH handles irreplaceable photo libraries, so a release is not published without an upgrade, rollback, removal and
recovery guide. This check makes that a gate rather than a convention:

- rufh/MIGRATION.md exists and has the required sections and terms;
- README.md and rufh/RELEASE-NOTES.md link to it.

It reads files only. Run it from anywhere: python3 .github/scripts/rufh-migration-docs.py
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / "rufh" / "MIGRATION.md"
README = ROOT / "README.md"
NOTES = ROOT / "rufh" / "RELEASE-NOTES.md"

# A section is a heading; the text after it changes with every release.
REQUIRED_HEADINGS = [
    "## Compatibility matrix",
    "## Upgrade",
    "## Rollback",
    '## Stock Immich: installing, removing, and what "image switch" means',
    "## Data preservation and loss",
    "## Failure recovery",
    "## Version restrictions and database downgrade limits",
]

# The facts a reader must be able to find without inferring them.
REQUIRED_TERMS = [
    "Official Immich app",
    "RUFH app",
    "`rufh-v30` app",
    "`rufh-rc31-8` app",
    "server-side unfinished uploads",
    "Android local upload queue",
    "rufh-partial",
    "restoring a compatible backup",
    "rufh-purge",
    "fork's settings",
]

MIN_BYTES = 6000


def fail(message: str) -> int:
    print(f"FAIL: {message}")
    return 1


def main() -> int:
    if not MIGRATION.is_file():
        return fail(f"{MIGRATION.relative_to(ROOT)} is missing")

    text = MIGRATION.read_text(encoding="utf-8")
    if len(text.encode("utf-8")) < MIN_BYTES:
        return fail(f"{MIGRATION.relative_to(ROOT)} is too short to be the migration guide")

    for heading in REQUIRED_HEADINGS:
        if heading not in text:
            return fail(f'{MIGRATION.relative_to(ROOT)} has no "{heading}" section')

    lowered = text.lower()
    for term in REQUIRED_TERMS:
        if term.lower() not in lowered:
            return fail(f'{MIGRATION.relative_to(ROOT)} does not mention "{term}"')

    # Switching the Docker image is not uninstalling the fork. The warning must stay explicit.
    if "switching the image is not uninstalling" not in lowered:
        return fail(f'{MIGRATION.relative_to(ROOT)} does not say that switching the image is not uninstalling RUFH')

    # On a release tag, the guide must name the release being published, so a stale guide cannot pass.
    # On a release tag, the guide must cover the release being published. A point release in an RC series changes
    # fixes, not the migration procedure, so the series is enough and the next RC in it needs no doc-only commit. A new
    # series or a stable release needs the guide updated.
    release_tag = os.environ.get("GITHUB_REF_NAME", "")
    if release_tag.startswith("rufh-rc"):
        series = re.sub(r"-\d+$", "", release_tag)
        if series not in text:
            return fail(
                f"{MIGRATION.relative_to(ROOT)} does not mention the release series being published ({series}); "
                "update the guide before releasing"
            )
    elif release_tag.startswith("rufh-v") and release_tag not in text:
        return fail(
            f"{MIGRATION.relative_to(ROOT)} does not mention the stable release being published ({release_tag}); "
            "update the guide before releasing"
        )

    for path in (README, NOTES):
        if not path.is_file():
            return fail(f"{path.relative_to(ROOT)} is missing")
        body = path.read_text(encoding="utf-8")
        if "MIGRATION.md" not in body:
            return fail(f"{path.relative_to(ROOT)} does not link to rufh/MIGRATION.md")

    print(
        "Migration documentation: rufh/MIGRATION.md has every required section and term, and README.md and "
        "rufh/RELEASE-NOTES.md link to it."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
