#!/usr/bin/env python3
"""RUFH-FIX step 175: fail when a `///` doc comment ends up on a different declaration.

For every Dart file changed between BASE and HEAD, each doc-comment block is keyed by its
first line and mapped to the declaration that follows it. If a block that documented `x`
in BASE documents `y` in HEAD, and `x` still exists in HEAD, the comment was separated
from the code it describes (step 173 put a helper between `_getOffset` and its comment;
issue #190).

Usage: rufh-doc-comment-targets.py BASE [HEAD]   (git revisions; HEAD defaults to HEAD)
"""

import re
import subprocess
import sys

DECL_PATTERNS = [
    re.compile(r"\b(?:class|enum|mixin|extension|typedef)\s+(\w+)"),
    re.compile(r"\bget\s+(\w+)"),
    re.compile(r"\bset\s+(\w+)"),
    re.compile(r"(\w+)\s*(?:<[^()]*>)?\s*\("),
    re.compile(r"(\w+)\s*(?:=|;)"),
]


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def declaration_name(line: str) -> str | None:
    for pattern in DECL_PATTERNS:
        match = pattern.search(line)
        if match:
            return match.group(1)
    return None


def doc_targets(source: str) -> tuple[dict[str, str], set[str]]:
    """Map each doc block's first line to the declaration after it; also return all names."""
    targets: dict[str, str] = {}
    names: set[str] = set()
    lines = source.splitlines()
    i = 0
    while i < len(lines):
        stripped = lines[i].strip()
        if not stripped.startswith("///"):
            i += 1
            continue
        key = stripped
        while i < len(lines) and lines[i].strip().startswith("///"):
            i += 1
        while i < len(lines) and (not lines[i].strip() or lines[i].strip().startswith("@")):
            i += 1
        if i < len(lines):
            name = declaration_name(lines[i])
            if name:
                targets.setdefault(key, name)
                names.add(name)
    for line in lines:
        if not line.strip().startswith("//"):
            name = declaration_name(line)
            if name:
                names.add(name)
    return targets, names


def show(rev: str, path: str) -> str | None:
    try:
        return git("show", f"{rev}:{path}")
    except subprocess.CalledProcessError:
        return None


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    base = sys.argv[1]
    head = sys.argv[2] if len(sys.argv) > 2 else "HEAD"
    changed = git("diff", "--name-only", "--diff-filter=M", base, head, "--", "*.dart").split()
    problems = []
    for path in changed:
        before, after = show(base, path), show(head, path)
        if before is None or after is None:
            continue
        old_targets, _ = doc_targets(before)
        new_targets, new_names = doc_targets(after)
        for key, old_name in old_targets.items():
            new_name = new_targets.get(key)
            if new_name and new_name != old_name and old_name in new_names:
                problems.append(f"{path}: the doc comment '{key}' moved from `{old_name}` to `{new_name}`")
    for problem in problems:
        print(problem)
    print(f"Doc comment targets: {len(changed)} changed Dart files checked, {len(problems)} problem(s).")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
