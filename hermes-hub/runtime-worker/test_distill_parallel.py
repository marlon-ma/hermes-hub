"""Parallel distillation: results must equal serial, dedupe must stay global,
and a failed chunk must not poison its siblings."""

from __future__ import annotations

import json
import pathlib
import tempfile
import unittest
from unittest import mock

from personal_import import MEMORY_DB
from personal_import import memorydb
from personal_import.distill import EXTRACTOR_SYSTEM, run_distill
from personal_import.pipeline import stage_archive


GEMINI_HTML = """<html><body>
<div class="outer-cell mdl-cell"><div class="mdl-grid">
<div class="header-cell mdl-cell"><p class="mdl-typography--title">Gemini Apps<br></p></div>
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">Prompted EAD renewal<br>Aug 6, 2026, 1:13:38 PM EDT<br><p>File Form I-765.</p><br></div>
<div class="content-cell mdl-cell mdl-typography--text-right"><br></div>
<div class="content-cell mdl-cell mdl-typography--caption"><b>Details:</b><br><a href="https://gemini.google.com/app/aabbcc112233">link</a></div>
</div></div></div>
<div class="outer-cell mdl-cell"><div class="mdl-grid">
<div class="header-cell mdl-cell"><p class="mdl-typography--title">Gemini Apps<br></p></div>
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">Prompted budget planning<br>Aug 5, 2026, 9:00:00 AM EDT<br><p>Track monthly spending.</p><br></div>
<div class="content-cell mdl-cell mdl-typography--caption"><a href="https://gemini.google.com/app/aabbcc112233">link</a></div>
</div></div></div>
<div class="outer-cell mdl-cell"><div class="mdl-grid">
<div class="header-cell mdl-cell"><p class="mdl-typography--title">Gemini Apps<br></p></div>
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">Prompted travel plans<br>Aug 4, 2026, 9:00:00 AM EDT<br><p>Book flights early.</p><br></div>
<div class="content-cell mdl-cell mdl-typography--caption"><a href="https://gemini.google.com/app/aabbcc112233">link</a></div>
</div></div></div>
</body></html>"""


def _write_gemini(root: pathlib.Path) -> None:
    target = root / "Takeout" / "My Activity" / "Gemini Apps"
    target.mkdir(parents=True)
    (target / "MyActivity.html").write_text(GEMINI_HTML, encoding="utf-8")


def _memory_rows(tmp: pathlib.Path):
    conn = memorydb.connect(tmp / MEMORY_DB)
    return sorted(
        (row["id"], row["content"])
        for row in conn.execute("SELECT id, content FROM memories").fetchall()
    )


class ParallelDistillTest(unittest.TestCase):
    def _distill(self, parallel: int):
        tmp = pathlib.Path(tempfile.mkdtemp())
        root = tmp / "export"
        root.mkdir()
        _write_gemini(root)
        stage_archive([root], tmp)
        totals = run_distill(
            tmp,
            policy="personal",
            actor_id="u1",
            engine_name="mock",
            job_id="j",
            parallel=parallel,
        )
        return totals, _memory_rows(tmp)

    def test_parallel_equals_serial(self) -> None:
        serial_totals, serial_rows = self._distill(1)
        parallel_totals, parallel_rows = self._distill(4)
        self.assertEqual(parallel_totals, serial_totals)
        self.assertEqual(parallel_rows, serial_rows)
        self.assertGreater(len(serial_rows), 0)

    def test_cross_chunk_dedupe_stays_global_under_parallelism(self) -> None:
        tmp = pathlib.Path(tempfile.mkdtemp())
        chunks = [
            {"text": "one", "conv_ids": ["a"], "final_conv_ids": ["a"]},
            {"text": "two", "conv_ids": ["b"], "final_conv_ids": ["b"]},
        ]
        extraction = {
            "conversations": [{
                "conv_id": "x",
                "tags": ["personal"],
                "candidates": [{
                    "content": "The user tracks monthly spending carefully every week.",
                    "kind": "fact",
                    "confidence": 0.9,
                    "durability": 0.9,
                    "importance": 2,
                }],
            }],
        }
        curation = {"decisions": [{"i": 0, "action": "retain",
                                   "confidence": 0.9, "durability": 0.9,
                                   "importance": 2, "reason": "keep"}]}

        def fake_call_json(engine, system, user, attempts=3):
            if "curator" in system.lower():
                return curation
            return extraction

        with mock.patch("personal_import.distill.build_chunks", return_value=chunks), \
             mock.patch("personal_import.distill._call_json", side_effect=fake_call_json):
            totals = run_distill(
                tmp,
                policy="personal",
                actor_id="u1",
                engine_name="mock",
                job_id="j",
                parallel=2,
            )
        rows = _memory_rows(tmp)
        self.assertEqual(len(rows), 1, "the duplicate candidate must be deduped")
        self.assertEqual(totals["deduped"], 1)
        self.assertEqual(totals["facts_retained"], 1)

    def test_failed_chunk_does_not_poison_siblings(self) -> None:
        tmp = pathlib.Path(tempfile.mkdtemp())
        chunks = [
            {"text": "good", "conv_ids": ["a"], "final_conv_ids": ["a"]},
            {"text": "boom", "conv_ids": ["b"], "final_conv_ids": ["b"]},
        ]
        extraction = {
            "conversations": [{
                "conv_id": "x",
                "tags": ["personal"],
                "candidates": [{
                    "content": "The user prefers concise summaries with clear headings.",
                    "kind": "preference",
                    "confidence": 0.9,
                    "durability": 0.9,
                    "importance": 2,
                }],
            }],
        }

        from personal_import.distill import ChunkFailure

        def fake_call_json(engine, system, user, attempts=3):
            if "curator" in system.lower():
                return {"decisions": [{"i": 0, "action": "retain",
                                       "confidence": 0.9, "durability": 0.9,
                                       "importance": 2, "reason": "keep"}]}
            if "boom" in user:
                raise ChunkFailure("boom")
            return extraction

        with mock.patch("personal_import.distill.build_chunks", return_value=chunks), \
             mock.patch("personal_import.distill._call_json", side_effect=fake_call_json):
            totals = run_distill(
                tmp,
                policy="personal",
                actor_id="u1",
                engine_name="mock",
                job_id="j",
                parallel=2,
            )
        self.assertEqual(totals["failed_chunks"], 1)
        self.assertEqual(totals["facts_retained"], 1)
        self.assertEqual(len(_memory_rows(tmp)), 1)


if __name__ == "__main__":
    unittest.main()
