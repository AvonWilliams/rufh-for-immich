#!/usr/bin/env python3
"""Static migration checks for the RUFH fork. Read-only, no database, no network.

Usage: static_checks.py [repo] [tag ...]
Default tags: rufh-v15 rufh-v17 rufh-v22 rufh-v23 (released images). Missing tags are reported, not fatal.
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


def scan_migrations(repo, ref):
    order = order_at(repo, ref)
    if order is None:
        return [f"{ref}: ORDER missing"]
    findings = []
    for name in order:
        path = f"server/src/schema/migrations/{name}.ts"
        proc = git(repo, "show", f"{ref}:{path}")
        if proc.returncode != 0:
            continue
        body = proc.stdout
        for pattern, label in DESTRUCTIVE:
            for match in re.finditer(pattern, body, re.IGNORECASE):
                line = body.count("\n", 0, match.start()) + 1
                # The down() half legitimately drops the fork table; report only the up() half.
                up_end = body.find("export async function down")
                if up_end != -1 and match.start() > up_end:
                    continue
                findings.append(
                    {
                        "migration": name,
                        "line": line,
                        "operation": label,
                        "forkOwned": name in (
                            "1792998482788-AddAssetUploadTable",
                            "1793045122648-AddAssetUploadVisibility",
                            "1794048433474-AddAssetUploadSharedLink",
                            "1794700000000-AddAssetUploadMetadata",
                        ),
                    }
                )
    return findings


def check_ordered_setting(repo, ref):
    proc = git(repo, "grep", "-n", "allowUnorderedMigrations", ref, "--", "server/src")
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    return lines


def main():
    repo = sys.argv[1] if len(sys.argv) > 1 else "."
    tags = sys.argv[2:] or ["rufh-v15", "rufh-v17", "rufh-v22", "rufh-v23"]
    head = git(repo, "rev-parse", "--short", "HEAD").stdout.strip()

    findings = scan_migrations(repo, "HEAD")
    report = {
        "repo": repo,
        "head": head,
        "releasedTags": check_tags(repo, tags),
        "destructiveInUpForkOwned": [f for f in findings if f["forkOwned"]],
        "destructiveInUpUpstreamCount": len([f for f in findings if not f["forkOwned"]]),
        "orderedSetting": check_ordered_setting(repo, "HEAD"),
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
