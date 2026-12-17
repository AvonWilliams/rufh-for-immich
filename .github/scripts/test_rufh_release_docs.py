#!/usr/bin/env python3
"""Tests for the release-documentation guardrail.

The cases below are the actual mistakes found in the v32 review:
- a release-note MIGRATION link that resolves to the repository root;
- a link tagged with the previous release;
- an RC install command left in the current instructions;
- a legitimate historical RC reference that must not be rejected;
- unresolved placeholders and a stale "replace RC with stable" instruction.
"""

from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "rufh_release_docs", Path(__file__).resolve().parent / "rufh_release_docs.py"
)
docs = importlib.util.module_from_spec(_spec)
assert _spec.loader is not None
_spec.loader.exec_module(docs)

MIGRATION = """# Migration

## Upgrade

Current instructions.

## Rollback

## rufh-v32 to rufh-v30
"""


class ReleaseNoteLinkTests(unittest.TestCase):
    def test_relative_migration_link_is_rejected(self) -> None:
        errors = docs.check_notes_links("[MIGRATION.md](MIGRATION.md)", "rufh-v32", MIGRATION)
        self.assertTrue(any("relative" in error for error in errors), errors)

    def test_absolute_placeholder_link_is_accepted(self) -> None:
        text = (
            "[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#upgrade)"
        )
        self.assertEqual(docs.check_notes_links(text, "rufh-v32", MIGRATION), [])

    def test_absolute_link_with_previous_tag_is_rejected(self) -> None:
        text = (
            "[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v31/rufh/MIGRATION.md)"
        )
        errors = docs.check_notes_links(text, "rufh-v32", MIGRATION)
        self.assertTrue(any("not the release tag" in error for error in errors), errors)

    def test_absolute_link_with_current_tag_is_accepted(self) -> None:
        text = (
            "[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v32/rufh/MIGRATION.md)"
        )
        self.assertEqual(docs.check_notes_links(text, "rufh-v32", MIGRATION), [])

    def test_missing_anchor_is_rejected(self) -> None:
        text = (
            "[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/rufh-v32/rufh/MIGRATION.md#missing)"
        )
        errors = docs.check_notes_links(text, "rufh-v32", MIGRATION)
        self.assertTrue(any("no matching heading" in error for error in errors), errors)


class CommandTests(unittest.TestCase):
    def test_current_tag_command_is_accepted(self) -> None:
        text = "## Upgrade\n\n./rufh-setup.sh install --tag rufh-v32\n"
        self.assertEqual(docs.check_commands(text, "rufh-v32", "README.md"), [])

    def test_old_release_asset_and_verify_commands_are_rejected(self) -> None:
        for command in (
            "curl -fsSLO https://github.com/AvonWilliams/rufh-for-immich/releases/download/rufh-v32/rufh-setup.sh",
            "gh release verify rufh-v32",
            "gh release verify-asset rufh-v32 rufh-setup.sh",
        ):
            errors = docs.check_commands(f"## Upgrade\n\n{command}\n", "rufh-v35", "README.md")
            self.assertEqual(len(errors), 1, command)

    def test_rc_command_in_current_section_is_rejected(self) -> None:
        text = "## Upgrade\n\n./rufh-setup.sh install --tag rufh-rc31-8\n"
        errors = docs.check_commands(text, "rufh-v32", "README.md")
        self.assertTrue(any("rufh-rc31-8" in error for error in errors), errors)

    def test_historical_rc_command_is_allowed(self) -> None:
        text = "## Historical RC instructions\n\n./rufh-setup.sh install --tag rufh-rc31-8\n"
        self.assertEqual(docs.check_commands(text, "rufh-v32", "README.md"), [])

    def test_replace_rc_with_stable_is_rejected(self) -> None:
        text = "## Upgrade\n\nReplace `rufh-rc31-8` with the stable tag in the image names.\n"
        errors = docs.check_commands(text, "rufh-v32", "README.md")
        self.assertTrue(any("replace" in error for error in errors), errors)

    def test_unresolved_angle_tag_is_rejected(self) -> None:
        text = "## Upgrade\n\n./rufh-setup.sh install --tag <release-tag>\n"
        errors = docs.check_commands(text, "rufh-v32", "README.md")
        self.assertTrue(any("unresolved" in error for error in errors), errors)


class PlaceholderTests(unittest.TestCase):
    def test_unknown_placeholder_is_rejected(self) -> None:
        errors = docs.check_placeholders("{{FOO}}")
        self.assertTrue(errors)

    def test_release_notes_placeholders_are_allowed(self) -> None:
        text = "{{TAG}} {{IMAGE}} {{DIGEST}} {{COMMIT}} {{APK}} {{APK_SHA256}} {{RUN_URL}}"
        self.assertEqual(docs.check_placeholders(text, allow=docs.ALLOWED_PLACEHOLDERS), [])

    def test_final_body_rejects_any_placeholder(self) -> None:
        self.assertTrue(docs.check_placeholders("{{TAG}}"))


class LinkTests(unittest.TestCase):
    def test_root_relative_migration_link_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("[MIGRATION.md](MIGRATION.md)\n", encoding="utf-8")
            (root / "rufh").mkdir()
            (root / "rufh" / "MIGRATION.md").write_text(MIGRATION, encoding="utf-8")
            errors = docs.check_links("[MIGRATION.md](MIGRATION.md)", "README.md", root)
            self.assertTrue(any("does not exist" in error for error in errors), errors)

    def test_correct_relative_link_and_anchor_is_accepted(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "rufh").mkdir()
            (root / "rufh" / "MIGRATION.md").write_text(MIGRATION, encoding="utf-8")
            errors = docs.check_links("[MIGRATION.md](rufh/MIGRATION.md#upgrade)", "README.md", root)
            self.assertEqual(errors, [])


class AppMetadataTests(unittest.TestCase):
    def check(self, base_named: str) -> list[str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".github").mkdir()
            (root / ".github" / "rufh-upstream-base").write_text("v3.4.3\n", encoding="utf-8")
            (root / "mobile").mkdir()
            (root / "mobile" / "pubspec.yaml").write_text("version: 3.4.3+3040399\n", encoding="utf-8")
            files = {name: f"Immich {base_named}, app build 3040399" for name in docs.FILES}
            return docs.check_app_metadata(files, root)

    def test_docs_naming_an_older_base_are_rejected(self) -> None:
        errors = self.check("v3.4.2")
        self.assertTrue(errors, errors)
        self.assertTrue(all("v3.4.3" in error for error in errors), errors)

    def test_docs_naming_the_upstream_base_are_accepted(self) -> None:
        self.assertEqual(self.check("v3.4.3"), [])


if __name__ == "__main__":
    unittest.main()
