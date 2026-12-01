#!/usr/bin/env python3
"""Static migration checks for the RUFH fork. Read-only, no database, no network.

Usage: static_checks.py [repo] [tag ...]
The tags are releases of the fork, compared in the order given. Exit 1 on any problem: a migration that is renamed, removed,
out of order or not listed, or a destructive statement in a migration of the fork.
"""

import json
import re
import subprocess
import sys

DESTRUCTIVE = [
    (r"DROP\s+TABLE", "DROP TABLE"),
    (r"DROP\s+COLUMN", "DROP COLUMN"),
    (r"ALTER\s+COLUMN", "ALTER COLUMN"),
    (r"RENAME\s+TO", "RENAME"),
    (r"TRUNCATE", "TRUNCATE"),
    (r"DELETE\s+FROM", "DELETE FROM"),
    (r"DROP\s+TYPE", "DROP TYPE"),
]


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True)


def order_at(repo, ref):
    proc = git(repo, "show", f"{ref}:server/src/schema/migrations/ORDER")
    if proc.returncode != 0:
        return None
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def files_at(repo, ref):
    proc = git(repo, "ls-tree", "--name-only", ref, "server/src/schema/migrations/")
    if proc.returncode != 0:
        return None
    return sorted(
        line.rsplit("/", 1)[-1][:-3]
        for line in proc.stdout.splitlines()
        if line.endswith(".ts") and not line.endswith(".spec.ts")
    )


def check_order(repo, ref, order, files):
    problems = []
    if files is None or order is None:
        return [f"{ref}: ORDER or migration directory missing"]
    stamps = []
    for name in order:
        match = re.match(r"^(\d+)-", name)
        if not match:
            problems.append(f"{ref}: ORDER entry without numeric prefix: {name}")
            continue
        stamps.append(int(match.group(1)))
    if stamps != sorted(stamps):
        problems.append(f"{ref}: ORDER is not ascending by timestamp")
    missing_files = sorted(set(order) - set(files))
    missing_order = sorted(set(files) - set(order))
    if missing_files:
        problems.append(f"{ref}: listed in ORDER but no file: {missing_files}")
    if missing_order:
        problems.append(f"{ref}: file not listed in ORDER: {missing_order}")
    return problems


def check_tags(repo, tags):
    report = {"tags": {}, "problems": []}
    previous = None
    previous_tag = None
    for tag in tags:
        if git(repo, "rev-parse", "--verify", f"{tag}^{{commit}}").returncode != 0:
            report["problems"].append(f"{tag}: tag not present locally")
            continue
        order = order_at(repo, tag)
        files = files_at(repo, tag)
        problems = check_order(repo, tag, order, files)
        report["tags"][tag] = {
            "commit": git(repo, "rev-parse", "--short", f"{tag}^{{commit}}").stdout.strip(),
            "migrationCount": len(order or []),
            "problems": problems,
        }
        report["problems"].extend(problems)
        if previous is not None and order is not None:
            removed = sorted(set(previous) - set(order))
            added = sorted(set(order) - set(previous))
            if removed:
                report["problems"].append(f"{previous_tag} -> {tag}: migration names removed or renamed: {removed}")
            report["tags"][tag]["addedSincePrevious"] = added
        previous, previous_tag = order, tag
    return report


def scan_fork_migrations(repo, ref):
    """Destructive statements in the up() half of the fork's own migrations."""
    folder = "server/src/schema/rufh-migrations/"
    names = [n for n in git(repo, "ls-tree", "--name-only", ref, folder).stdout.split() if n.endswith(".ts")]
    if not names:
        return [f"{ref}: no migration in {folder}"]
    problems = []
    for name in names:
        body = git(repo, "show", f"{ref}:{name}").stdout
        up = body.split("export async function down")[0]
        for pattern, label in DESTRUCTIVE:
            for match in re.finditer(pattern, up, re.IGNORECASE):
                line = up.count("\n", 0, match.start()) + 1
                problems.append(f"{ref}: {name}:{line}: {label} in up()")
    return problems


def check_ordered_setting(repo, ref):
    proc = git(repo, "grep", "-n", "allowUnorderedMigrations", ref, "--", "server/src")
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    return lines


def main():
    repo = sys.argv[1] if len(sys.argv) > 1 else "."
    tags = [tag for tag in sys.argv[2:] if tag] or ["HEAD"]
    releases = check_tags(repo, tags)
    problems = releases["problems"] + scan_fork_migrations(repo, "HEAD")
    if check_ordered_setting(repo, "HEAD") == []:
        problems.append("HEAD: allowUnorderedMigrations is not set anywhere in server/src")
    print(json.dumps({"repo": repo, "releases": releases, "problems": problems}, indent=2))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
