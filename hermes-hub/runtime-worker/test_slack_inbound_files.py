"""attach_slack_files: Slack file refs → multimodal content parts, with fakes."""

from __future__ import annotations

import base64
import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_files_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)

PNG_BYTES = b"\x89PNG\r\n\x1a\nfakepixels"


def job_with(files) -> dict:
    return {
        "id": "job-1",
        "message": "what is in this photo?",
        "source_metadata": {"slack_files": files},
    }


def fake_fetch(file_id: str) -> dict:
    return {
        "ok": True,
        "file": {
            "id": file_id,
            "size": len(PNG_BYTES),
            "url_private_download": f"https://files.slack.com/{file_id}",
        },
    }


class AttachSlackFilesTests(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.dict("os.environ", {"MY_SAAD_SLACK_BOT_TOKEN": "xoxb-test"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_image_becomes_multimodal_part_mirroring_dashboard_shape(self) -> None:
        job = job_with([{"id": "F12345678", "mimetype": "image/png", "name": "receipt.png"}])
        WORKER.attach_slack_files(job, fetch=fake_fetch, download=lambda url: PNG_BYTES)
        content = job["multimodal_content"]
        self.assertEqual(content[0], {"type": "text", "text": "what is in this photo?"})
        self.assertEqual(content[1]["type"], "image_url")
        self.assertEqual(content[1]["image_url"]["detail"], "auto")
        expected_url = f"data:image/png;base64,{base64.b64encode(PNG_BYTES).decode()}"
        self.assertEqual(content[1]["image_url"]["url"], expected_url)

    def test_no_files_is_a_noop(self) -> None:
        job = {"id": "job-1", "message": "hi", "source_metadata": {}}
        WORKER.attach_slack_files(job, fetch=fake_fetch, download=lambda url: PNG_BYTES)
        self.assertNotIn("multimodal_content", job)

    def test_pdf_degrades_to_text_note(self) -> None:
        job = job_with([{"id": "F12345678", "mimetype": "application/pdf", "name": "deck.pdf"}])
        WORKER.attach_slack_files(job, fetch=fake_fetch, download=lambda url: PNG_BYTES)
        self.assertNotIn("multimodal_content", job)
        self.assertIn("deck.pdf is not an image", job["input_content"])

    def test_failed_download_degrades_to_note_and_keeps_the_turn(self) -> None:
        job = job_with([{"id": "F12345678", "mimetype": "image/png", "name": "photo.png"}])
        WORKER.attach_slack_files(job, fetch=fake_fetch, download=lambda url: None)
        self.assertNotIn("multimodal_content", job)
        self.assertIn("photo.png could not be fetched", job["input_content"])

    def test_oversized_file_is_refused_before_download(self) -> None:
        def fat_fetch(file_id: str) -> dict:
            info = fake_fetch(file_id)
            info["file"]["size"] = WORKER.MAX_SLACK_IMAGE_BYTES + 1
            return info

        downloads: list[str] = []
        job = job_with([{"id": "F12345678", "mimetype": "image/png", "name": "huge.png"}])
        WORKER.attach_slack_files(job, fetch=fat_fetch, download=lambda url: downloads.append(url))
        self.assertEqual(downloads, [])
        self.assertIn("too large", job["input_content"])

    def test_invalid_file_id_is_skipped_silently(self) -> None:
        job = job_with([{"id": "not-a-file-id", "mimetype": "image/png", "name": "x.png"}])
        WORKER.attach_slack_files(job, fetch=fake_fetch, download=lambda url: PNG_BYTES)
        self.assertNotIn("multimodal_content", job)
        self.assertNotIn("input_content", job)

    def test_mixed_batch_keeps_good_image_and_notes_bad_one(self) -> None:
        job = job_with([
            {"id": "F12345678", "mimetype": "image/png", "name": "ok.png"},
            {"id": "F87654321", "mimetype": "application/pdf", "name": "no.pdf"},
        ])
        WORKER.attach_slack_files(job, fetch=fake_fetch, download=lambda url: PNG_BYTES)
        content = job["multimodal_content"]
        self.assertEqual(len(content), 2)  # text + one image
        self.assertIn("no.pdf is not an image", content[0]["text"])


if __name__ == "__main__":
    unittest.main()
