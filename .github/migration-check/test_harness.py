#!/usr/bin/env python3
"""Tests of harness.py compare on hand-made fingerprints: python3 -m unittest discover -s .github/migration-check"""

import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from argparse import Namespace

_spec = importlib.util.spec_from_file_location(
    "harness", os.path.join(os.path.dirname(os.path.abspath(__file__)), "harness.py")
)
harness = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(harness)

USER = "bd00ba7f-6ceb-48c3-a7c4-63f976a96b4d"
UNFINISHED = f"upload/{USER}/69/6b/696b18e8-a7b2-49b4-b4b8-44a9525c4ac8.png"
MOVED = f"rufh-partial/{USER}/69/6b/696b18e8-a7b2-49b4-b4b8-44a9525c4ac8.png"
FINISHED = f"upload/{USER}/12/34/12345678-0000-4000-8000-000000000000.jpg"


class CompareTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.outdir = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def phase(self, name, unfinished, files, partial=None):
        folder = os.path.join(self.outdir, name)
        os.makedirs(folder)
        report = {"tables": {}, "migrations": ["1"], "unfinished": unfinished}
        for table in harness.CORE_TABLES:
            report["tables"][table] = {"present": True, "count": 0}
            open(os.path.join(folder, f"{table}.rows"), "w").close()
        with open(os.path.join(folder, "fingerprint.json"), "w") as fh:
            json.dump(report, fh)
        with open(os.path.join(folder, "files.md5"), "w") as fh:
            fh.writelines(f"{md5}  {path}\n" for path, md5 in files.items())
        if partial is not None:
            with open(os.path.join(folder, "partial.md5"), "w") as fh:
                fh.writelines(f"{md5}  {path}\n" for path, md5 in partial.items())

    def verdict(self):
        args = Namespace(outdir=self.outdir, before="pre", after="post", verdict="no-loss", removed_file=[])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = harness.cmd_compare(args)
        return code, out.getvalue().splitlines()[-1]

    def test_unfinished_file_moved_to_its_partial_path_passes(self):
        self.phase("pre", [UNFINISHED], {UNFINISHED: "aa", FINISHED: "bb"})
        self.phase("post", [MOVED], {FINISHED: "bb"}, {MOVED: "aa"})
        code, line = self.verdict()
        self.assertEqual(code, 0, line)
        self.assertTrue(line.startswith("VERDICT: PASS"), line)

    def test_unfinished_file_deleted_fails(self):
        self.phase("pre", [UNFINISHED], {UNFINISHED: "aa", FINISHED: "bb"})
        self.phase("post", [MOVED], {FINISHED: "bb"}, {})
        code, line = self.verdict()
        self.assertEqual(code, 3, line)
        self.assertIn("upload tree: 1 file(s) removed", line)

    def test_unfinished_file_at_another_partial_path_fails(self):
        self.phase("pre", [UNFINISHED], {UNFINISHED: "aa"})
        self.phase("post", [], {}, {f"rufh-partial/{USER}/00/00/696b18e8-a7b2-49b4-b4b8-44a9525c4ac8.png": "aa"})
        self.assertEqual(self.verdict()[0], 3)

    def test_unfinished_file_moved_with_other_bytes_fails(self):
        self.phase("pre", [UNFINISHED], {UNFINISHED: "aa"})
        self.phase("post", [MOVED], {}, {MOVED: "cc"})
        self.assertEqual(self.verdict()[0], 3)

    def test_finished_file_moved_to_partial_folder_fails(self):
        self.phase("pre", [], {FINISHED: "bb"})
        self.phase("post", [], {}, {"rufh-partial/" + FINISHED.removeprefix("upload/"): "bb"})
        self.assertEqual(self.verdict()[0], 3)

    def test_unfinished_file_removed_without_a_partial_listing_fails(self):
        self.phase("pre", [UNFINISHED], {UNFINISHED: "aa"})
        self.phase("post", [], {})
        self.assertEqual(self.verdict()[0], 3)


if __name__ == "__main__":
    unittest.main()
