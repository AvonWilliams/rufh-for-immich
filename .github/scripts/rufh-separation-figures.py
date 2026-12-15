#!/usr/bin/env python3
"""Check that the code separation figures in rufh/SEPARATION.md and README.md match the code.

The figures count how much of the fork's change sits in files of its own and how much changes Immich's files,
from `git diff` between the Immich release the fork is based on and HEAD.

Usage: rufh-separation-figures.py [--write] [BASE]

BASE defaults to the tag named in .github/rufh-upstream-base. Without --write, it exits 1 when the numbers table in
rufh/SEPARATION.md differs from the code, or when a figure in README.md's "Code separation" section is further from
it than the tolerance below. With --write, it rewrites both tables of rufh/SEPARATION.md instead of failing on them, and
still checks the README (its figures are prose, corrected by hand).
"""

import re
import subprocess
import sys
from collections import defaultdict

REPORT = "rufh/SEPARATION.md"
README = "README.md"
KINDS = ["Source", "Tests", "Generated", "CI", "Docs", "Config"]
# How far a rounded "about" figure in the README may be from the code: files, and percentage points
FILE_TOLERANCE = 3
PERCENT_TOLERANCE = 1.5


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def kind(path):
    """The kinds rufh/SEPARATION.md describes in "How the numbers were measured"."""
    if re.search(r"(^server/src/queries/.*\.sql$|^open-api/|^packages/sdk/|\.g\.dart$|\.drift\.dart$"
                 r"|^mobile/drift_schemas/|pnpm-lock\.yaml$|mise\.lock$)", path):
        return "Generated"
    if re.search(r"(\.spec\.ts$|^server/test/|^e2e/|^mobile/test/|_test\.dart$)", path):
        return "Tests"
    if re.search(r"(\.md$|^docs/|^\.github/ISSUE_TEMPLATE|pull_request_template|^(rufh/)?design/)", path):
        return "Docs"
    if path.startswith(".github/"):
        return "CI"
    if re.search(r"^(server/src/|mobile/lib/|web/src/)", path) or path.endswith(".sh"):
        return "Source"
    return "Config"


def area(path):
    """The rows of rufh/SEPARATION.md's per-area table."""
    for prefix, name in (("server/", "Server"), ("mobile/", "Android application"), ("web/", "Web application"),
                         ("i18n/", "Web application"), ("open-api/", "API description and SDK"), ("packages/", "API description and SDK"),
                         ("e2e/", "End-to-end tests")):
        if path.startswith(prefix):
            return name
    if path == "rufh/Dockerfile":
        return "Server"
    if kind(path) == "Docs":
        return "Documentation"
    if path.startswith(".github/") or (path.startswith("rufh/") and path.endswith(".sh")) or path == "install.sh":
        return "CI and scripts"
    if path == "pnpm-lock.yaml":
        return "Root lockfile"
    return "Other"


def count(base):
    """Per kind and per area: [new files, lines in new files, changed files, lines added in them, lines removed]."""
    status = {}
    for line in git("diff", "--no-renames", "--name-status", base, "HEAD").splitlines():
        code, path = line.split("\t", 1)
        status[path] = code
    totals = defaultdict(lambda: [0, 0, 0, 0, 0])
    areas = defaultdict(lambda: [0, 0, 0, 0, 0])
    scripts = [0, 0]  # new installation scripts in rufh/: files, lines (counted as source, listed under CI)
    for line in git("diff", "--no-renames", "--numstat", base, "HEAD").splitlines():
        added, removed, path = line.split("\t", 2)
        added = int(added) if added != "-" else 0
        removed = int(removed) if removed != "-" else 0
        for row in (totals[kind(path)], areas[area(path)]):
            if status[path] == "A":
                row[0] += 1
                row[1] += added
            else:
                row[2] += 1
                row[3] += added
                row[4] += removed
        if status[path] == "A" and path.startswith("rufh/") and path.endswith(".sh"):
            scripts[0] += 1
            scripts[1] += added
    totals["All"] = [sum(totals[k][i] for k in KINDS) for i in range(5)]
    return totals, areas, scripts


def share(row):
    return 100 * row[1] / (row[1] + row[3]) if row[1] + row[3] else 0.0


def cells(name, row):
    values = [str(row[0]), f"{row[1]:,}", str(row[2]), f"+{row[3]:,} / −{row[4]:,}", f"{share(row):.1f}%"]
    return [f"**{v}**" for v in values] if name == "All" else values


def table_rows(text):
    """Where the numbers table is: from "## The numbers" to the per-area table."""
    start = text.index("## The numbers")
    end = text.index("The same totals by area", start)
    return start, end


def area_cells(name, row, scripts):
    if name == "CI and scripts":
        return [f"{row[0]} ({scripts[0]} are the installation scripts, counted as source above)",
                f"{row[1]:,} ({scripts[1]:,} counted as source above)", str(row[2])]
    values = [str(row[0]), f"{row[1]:,}", str(row[2])]
    return [f"**{v}**" for v in values] if name == "All" else values


def check_areas(text, areas, totals, scripts, write, problems):
    """The per-area table, from "The same totals by area" to the next heading."""
    start = text.index("The same totals by area")
    end = text.index("\n## ", start)
    section = text[start:end]
    rows = {**areas, "All": totals["All"]}
    for name in ["Server", "Android application", "Web application", "API description and SDK", "End-to-end tests",
                 "CI and scripts", "Documentation", "Root lockfile", "All"]:
        label = f"**{name}**" if name == "All" else name
        pattern = re.compile(rf"^(\| {re.escape(label)} +\|)(.*)$", re.M)
        match = pattern.search(section)
        if not match:
            problems.append(f"{REPORT}: no row for {name} in the per-area table")
            continue
        found = [c.strip() for c in match.group(2).split("|")[:3]]
        want = area_cells(name, rows[name], scripts)
        if found != want:
            problems.append(f"{REPORT}: per-area {name} row says {found}, the code gives {want}")
            if write:
                section = pattern.sub(lambda m: m.group(1) + " " + " | ".join(want) + " |", section, count=1)
    if areas.get("Other", [0])[0] or areas.get("Other", [0, 0, 0])[2]:
        problems.append(f"{REPORT}: files outside every area of the per-area table: add a row or an area rule")
    return text[:start] + section + text[end:]


def check_report(counts, write):
    totals, areas, scripts = counts
    text = open(REPORT, encoding="utf-8").read()
    problems = []
    text = check_areas(text, areas, totals, scripts, write, problems)
    start, end = table_rows(text)
    section = text[start:end]
    for name in KINDS + ["All"]:
        label = f"**{name}**" if name == "All" else name
        pattern = re.compile(rf"^(\| {re.escape(label)} +\|)(.*)$", re.M)
        match = pattern.search(section)
        if not match:
            problems.append(f"{REPORT}: no row for {name} in the numbers table")
            continue
        found = [c.strip() for c in match.group(2).split("|")[:5]]
        want = cells(name, totals[name])
        if found != want:
            problems.append(f"{REPORT}: {name} row says {found}, the code gives {want}")
            if write:
                section = pattern.sub(lambda m: m.group(1) + " " + " | ".join(want) + " |", section, count=1)
    if write and problems:
        open(REPORT, "w", encoding="utf-8").write(text[:start] + section + text[end:])
        print(f"{REPORT}: numbers table rewritten; run the formatter, then this check again")
        return []
    return problems


def check_readme(counts):
    totals = counts[0]
    text = open(README, encoding="utf-8").read()
    if "## Code separation" not in text:
        return [f"{README}: no \"Code separation\" section"]
    section = text[text.index("## Code separation"):]
    section = " ".join(section[:section.index("\n## ", 3)].split())
    source, tests = totals["Source"], totals["Tests"]
    code = [source[0] + tests[0], source[1] + tests[1], 0, source[3] + tests[3], 0]
    expected = [
        (r"about (\d+) change", source[2], FILE_TOLERANCE, "Immich source files changed"),
        (r"About (\d+)% of the source lines", share(source), PERCENT_TOLERANCE, "share of source lines in new files"),
        (r"about (\d+)% once the tests are counted", share(code), PERCENT_TOLERANCE, "share with tests"),
        (r"about (\d+) of Immich's files change", totals["All"][2], FILE_TOLERANCE, "Immich files changed in all"),
        (r"about (\d+) files are new", totals["All"][0], FILE_TOLERANCE, "new files"),
    ]
    problems = []
    for pattern, value, tolerance, what in expected:
        match = re.search(pattern, section)
        if not match:
            problems.append(f"{README}: the {what} figure (\"{pattern}\") is no longer in Code separation")
        elif abs(int(match.group(1)) - value) > tolerance:
            problems.append(f"{README}: {what} says about {match.group(1)}, the code gives {value:.1f}")
    return problems


def main():
    args = [a for a in sys.argv[1:] if a != "--write"]
    write = "--write" in sys.argv[1:]
    base = args[0] if args else open(".github/rufh-upstream-base", encoding="utf-8").read().strip()
    counts = count(base)
    totals = counts[0]
    problems = check_report(counts, write) + check_readme(counts)
    for name in KINDS + ["All"]:
        row = totals[name]
        print(f"{name:9} {row[0]:4} new ({row[1]:,} lines), {row[2]:3} changed (+{row[3]:,}/-{row[4]:,}), "
              f"{share(row):.1f}% in new files")
    if problems:
        print("\n".join(problems))
        print("Separation figures: FAIL (rewrite the table with --write; correct the README by hand)")
        return 1
    print("Separation figures: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
