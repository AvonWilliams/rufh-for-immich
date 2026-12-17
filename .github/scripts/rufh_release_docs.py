#!/usr/bin/env python3
"""Checks the release documentation that a published release points at.

The release notes are rendered on the GitHub Releases page, outside the repository tree, so a relative
``[MIGRATION.md](MIGRATION.md)`` link resolves to the repository root and fails. The same release notes must not
present an old release candidate's install command as the current one.

This check is run on the tag being published (``GITHUB_REF_NAME``) and on the generated release body. It checks:

- release-note MIGRATION links are absolute and point at ``/blob/<tag>/rufh/MIGRATION.md``;
- relative links and anchors in README, CHANGELOG, MIGRATION and RELEASE-NOTES resolve;
- current install commands use the tag being released (or the workflow's ``{{TAG}}`` placeholder);
- stale RC/previous-release commands are only allowed in a section explicitly marked historical;
- placeholders are limited to those the release workflow fills, and none remain in the final body;
- README, CHANGELOG, MIGRATION and RELEASE-NOTES agree on the current release tag.

Historical references in the compatibility matrix, the release-gate evidence and the "What changed" sections are
kept, because those sections are explicitly evidence, not current installation instructions.

Run from the repository root:
    python3 .github/scripts/rufh_release_docs.py --tag rufh-v32
    python3 .github/scripts/rufh_release_docs.py --release-body notes.md --tag rufh-v32
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

REPO = "AvonWilliams/rufh-for-immich"
README = "README.md"
CHANGELOG = "rufh/CHANGELOG.md"
MIGRATION = "rufh/MIGRATION.md"
NOTES = "rufh/RELEASE-NOTES.md"
FILES = (README, CHANGELOG, MIGRATION, NOTES)

ALLOWED_PLACEHOLDERS = {
    "TAG",
    "IMAGE",
    "DIGEST",
    "COMMIT",
    "APK",
    "APK_SHA256",
    "RUN_URL",
}

HEADING_RE = re.compile(r"^#{1,6}\s+(.+?)\s*$", re.M)
LINK_RE = re.compile(r"\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
PLACEHOLDER_RE = re.compile(r"\{\{([A-Z0-9_]+)\}\}")

# A section with one of these words in its heading is evidence/history, not the current installation procedure.
HISTORICAL_HEADING = re.compile(
    r"historical|history|evidence|previously tested|release gate|release record|"
    r"what changed in `rufh-v(?:30|31)`|testing|compatibility matrix",
    re.I,
)

# Any of these means the section itself says it is historical.
HISTORICAL_MARKER = re.compile(r"<!--\s*historical\s*-->", re.I)

COMMAND_PATTERNS = (
    # ./rufh-setup.sh install --tag rufh-v32
    re.compile(r"rufh-setup\.sh\s+install\s+--tag\s+[`'\"]?(?P<value>[^\s`'\"]+)"),
    # --image ghcr.io/...:rufh-v32
    re.compile(r"--image\s+[`'\"]?(?P<value>[^\s`'\"]+)"),
    # image: ghcr.io/...:rufh-v32 (YAML)
    re.compile(r"^\s*image:\s*(?P<value>\S+)", re.M),
    # https://raw.githubusercontent.com/.../rufh-v32/rufh/rufh-setup.sh
    re.compile(r"raw\.githubusercontent\.com/[^\s/]+/[^\s/]+/(?P<value>rufh-[^/\s]+)/rufh/"),
    # https://github.com/.../releases/download/rufh-v35/rufh-setup.sh
    re.compile(r"/releases/download/(?P<value>rufh-[^/\s]+)/"),
    # gh release verify rufh-v35, gh release verify-asset rufh-v35 rufh-setup.sh
    re.compile(r"gh release verify(?:-asset)?\s+(?P<value>\S+)"),
)

REPLACE_PATTERN = re.compile(r"\breplace\s+`?(rufh-(?:rc|v)[^`\s]+)`?\s+with", re.I)


class DocError(ValueError):
    """A release-documentation rule failed."""


def slug(heading: str) -> str:
    """GitHub's heading anchor, near enough for this repository's headings."""
    text = heading.strip().lower()
    text = re.sub(r"[^\w\s-]", "", text, flags=re.UNICODE)
    return re.sub(r"\s+", "-", text)


def headings(text: str) -> set[str]:
    return {slug(m.group(1)) for m in HEADING_RE.finditer(text)}


def section_for(lines: list[str], index: int) -> tuple[str, str]:
    """Return the nearest heading above a line and the text of that section."""
    start = 0
    heading = ""
    for i in range(index, -1, -1):
        match = HEADING_RE.match(lines[i])
        if match:
            heading = lines[i]
            start = i
            break
    end = len(lines)
    for j in range(index + 1, len(lines)):
        if HEADING_RE.match(lines[j]):
            end = j
            break
    return heading, "\n".join(lines[start:end])


def is_historical(heading: str, body: str) -> bool:
    return bool(HISTORICAL_HEADING.search(heading) or HISTORICAL_MARKER.search(body))


def command_tag(value: str) -> str | None:
    """The release tag named by an install command, if it names one."""
    value = value.strip("`'\"")
    if "{{TAG}}" in value:
        return "{{TAG}}"
    if value.startswith("<") or value.endswith(">"):
        return value
    if value.startswith("rufh-v") or value.startswith("rufh-rc"):
        return value
    if "/" in value:
        tail = value.rsplit("/", 1)[-1]
        if tail.startswith("rufh-v") or tail.startswith("rufh-rc"):
            return tail
    if ":" in value:
        tail = value.rsplit(":", 1)[-1]
        if tail.startswith("rufh-v") or tail.startswith("rufh-rc"):
            return tail
    return None


def check_placeholders(text: str, *, allow: set[str] | None = None) -> list[str]:
    errors: list[str] = []
    allow = allow or set()
    for name in PLACEHOLDER_RE.findall(text):
        if name not in ALLOWED_PLACEHOLDERS or name not in allow:
            errors.append(f"unresolved or unsupported placeholder {{{{ {name} }}}}")
    return errors


def check_commands(text: str, tag: str | None, filename: str) -> list[str]:
    """Reject stale install commands in current sections; allow them in historical sections."""
    errors: list[str] = []
    lines = text.splitlines()
    for index, line in enumerate(lines):
        for pattern in COMMAND_PATTERNS:
            match = pattern.search(line)
            if not match:
                continue
            value = match.group("value")
            found = command_tag(value)
            if not found:
                continue
            heading, body = section_for(lines, index)
            if is_historical(heading, body):
                continue
            if found.startswith("<") or found.endswith(">"):
                errors.append(f"{filename}: unresolved tag placeholder {found!r} in an install command")
                continue
            if tag and found not in {tag, "{{TAG}}"}:
                errors.append(
                    f"{filename}: current install command uses {found!r}, not the release tag {tag!r} "
                    f"(section {heading.strip()!r})"
                )
        match = REPLACE_PATTERN.search(line)
        if match:
            heading, body = section_for(lines, index)
            if not is_historical(heading, body):
                errors.append(
                    f"{filename}: asks the reader to replace {match.group(1)!r} rather than giving the "
                    f"current release command (section {heading.strip()!r})"
                )
    return errors


def check_notes_links(text: str, tag: str | None, migration_text: str) -> list[str]:
    """Every MIGRATION link in release notes must be absolute and point at rufh/MIGRATION.md."""
    errors: list[str] = []
    anchors = headings(migration_text)
    for match in LINK_RE.finditer(text):
        target = match.group(1)
        if "MIGRATION.md" not in target:
            continue
        parsed = urlparse(target.replace("{{TAG}}", tag or "{{TAG}}"))
        if parsed.scheme != "https" or parsed.netloc != "github.com":
            errors.append(
                f"release notes: MIGRATION link {target!r} is relative; use "
                f"https://github.com/{REPO}/blob/<tag>/rufh/MIGRATION.md"
            )
            continue
        path = parsed.path
        prefix = f"/{REPO}/blob/"
        if not path.startswith(prefix):
            errors.append(f"release notes: MIGRATION link {target!r} is not a blob URL for {REPO}")
            continue
        parts = path[len(prefix) :].split("/")
        if len(parts) < 3 or parts[1:] != ["rufh", "MIGRATION.md"]:
            errors.append(f"release notes: MIGRATION link {target!r} is not rooted at rufh/MIGRATION.md")
            continue
        url_tag = parts[0]
        if url_tag not in {"{{TAG}}", tag} and tag:
            errors.append(f"release notes: MIGRATION link {target!r} uses {url_tag!r}, not the release tag {tag!r}")
        if parsed.fragment and parsed.fragment not in anchors:
            errors.append(f"release notes: MIGRATION link {target!r} has no matching heading #{parsed.fragment}")
    return errors


def check_links(text: str, filename: str, root: Path, *, release_notes: bool = False) -> list[str]:
    """Check relative Markdown links and anchors. External links are left to the release-page check."""
    errors: list[str] = []
    for match in LINK_RE.finditer(text):
        target = match.group(1)
        if target.startswith(("http://", "https://", "mailto:")):
            continue
        if "{{" in target:
            continue
        path_part, _, fragment = target.partition("#")
        if path_part:
            target_path = (root / Path(filename).parent / path_part).resolve()
            try:
                target_path.relative_to(root.resolve())
            except ValueError:
                errors.append(f"{filename}: link {target!r} escapes the repository")
                continue
            if not target_path.is_file():
                errors.append(f"{filename}: link {target!r} does not exist")
                continue
        else:
            target_path = root / filename
        if fragment and target_path.is_file():
            try:
                target_text = target_path.read_text(encoding="utf-8")
            except OSError:
                continue
            if fragment not in headings(target_text):
                errors.append(f"{filename}: link {target!r} has no matching heading #{fragment}")
    return errors


def check_current_tag(files: dict[str, str], tag: str | None) -> list[str]:
    """The four documents must agree on the release being published."""
    if not tag:
        return []
    errors: list[str] = []
    if tag not in files[README]:
        errors.append(f"{README}: does not mention the release tag {tag!r}")
    if tag not in files[MIGRATION]:
        errors.append(f"{MIGRATION}: does not mention the release tag {tag!r}")
    if f"`{tag}`" not in files[CHANGELOG]:
        errors.append(f"{CHANGELOG}: has no heading for the release tag {tag!r}")
    if "{{TAG}}" not in files[NOTES] and tag not in files[NOTES]:
        errors.append(f"{NOTES}: does not use {{{{TAG}}}} or the release tag {tag!r}")
    return errors


def check_app_metadata(files: dict[str, str], root: Path) -> list[str]:
    """The release documents must name the same Immich base and app build as pubspec.yaml."""
    errors: list[str] = []
    pubspec = root / "mobile" / "pubspec.yaml"
    if not pubspec.is_file():
        return [f"{pubspec.relative_to(root)}: missing"]
    match = re.search(r"^version:\s*[0-9.]+\+([0-9]+)\s*$", pubspec.read_text(encoding="utf-8"), re.M)
    if not match:
        return [f"{pubspec.relative_to(root)}: version has no build number"]
    build = match.group(1)
    base = (root / ".github" / "rufh-upstream-base").read_text(encoding="utf-8").strip()
    for name in (README, CHANGELOG, MIGRATION, NOTES):
        if name in files and base not in files[name]:
            errors.append(f"{name}: does not name the Immich {base} base")
    for name in (CHANGELOG, MIGRATION, NOTES):
        if name in files and build not in files[name]:
            errors.append(f"{name}: does not name the app build {build}")
    return errors


def check_tree(root: Path, tag: str | None = None) -> list[str]:
    errors: list[str] = []
    files: dict[str, str] = {}
    for name in FILES:
        path = root / name
        if not path.is_file():
            errors.append(f"{name}: missing")
            continue
        files[name] = path.read_text(encoding="utf-8")

    if MIGRATION not in files or NOTES not in files:
        return errors

    for name, text in files.items():
        allow = ALLOWED_PLACEHOLDERS if name == NOTES else set()
        errors.extend(f"{name}: {e}" for e in check_placeholders(text, allow=allow))
        errors.extend(check_links(text, name, root, release_notes=(name == NOTES)))
        if name == NOTES:
            errors.extend(check_notes_links(text, tag, files[MIGRATION]))

    for name in (README, MIGRATION, NOTES):
        if name in files:
            errors.extend(check_commands(files[name], tag, name))

    errors.extend(check_current_tag(files, tag))
    errors.extend(check_app_metadata(files, root))
    return errors


def check_release_body(path: Path, tag: str, migration_text: str) -> list[str]:
    text = path.read_text(encoding="utf-8")
    errors = [f"{path.name}: {e}" for e in check_placeholders(text)]
    errors.extend(check_notes_links(text, tag, migration_text))
    errors.extend(check_commands(text, tag, path.name))
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--tag", default=os.environ.get("GITHUB_REF_NAME", ""))
    parser.add_argument("--release-body", type=Path)
    parser.add_argument("--self-test", action="store_true", help="run the unit tests and exit")
    args = parser.parse_args(argv)

    tag = args.tag.strip()
    if tag and not re.fullmatch(r"rufh-(?:v|rc)\d+(?:-\d+)?", tag):
        tag = ""

    if args.self_test:
        import unittest

        suite = unittest.defaultTestLoader.discover(str(Path(__file__).resolve().parent), pattern="test_rufh_release_docs.py")
        result = unittest.TextTestRunner(verbosity=2).run(suite)
        return 0 if result.wasSuccessful() else 1

    if args.release_body:
        migration = args.root / MIGRATION
        if not migration.is_file():
            print(f"FAIL: {MIGRATION} is missing")
            return 1
        errors = check_release_body(args.release_body, tag, migration.read_text(encoding="utf-8"))
    else:
        errors = check_tree(args.root, tag)

    if errors:
        for error in errors:
            print(f"FAIL: {error}")
        return 1
    where = f" for {tag}" if tag else ""
    print(f"Release documentation{where}: links, anchors, placeholders and current install commands are consistent.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
