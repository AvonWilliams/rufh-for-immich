#!/usr/bin/env python3
"""Print one markdown table from a compare JSON written by `harness.py compare`."""

import json
import sys

data = json.load(open(sys.argv[1]))
print(f"`{data['before']}` -> `{data['after']}`")
print()
print("| table | before | after | removed/changed | added |")
print("|---|---|---|---|---|")
for name, entry in data["tables"].items():
    if not entry["presentAfter"]:
        print(f"| {name} | {entry.get('countBefore', '-')} | missing | - | - |")
        continue
    print(f"| {name} | {entry['countBefore']} | {entry['countAfter']} | {entry['removed']} | {entry['added']} |")
print()
print(
    f"Upload tree: {data['files']['removedCount']} removed, {len(data['files']['changed'])} changed, "
    f"{data['files']['addedCount']} added. "
    f"Migrations: {len(data['migrations']['added'])} added, {len(data['migrations']['removed'])} removed."
)
