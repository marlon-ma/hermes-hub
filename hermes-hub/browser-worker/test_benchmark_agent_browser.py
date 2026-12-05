"""The comparison must reject successful commands with incorrect form results."""

import unittest
from urllib.parse import urlencode

from benchmark_agent_browser import require_success, validate_result


class BenchmarkValidationTests(unittest.TestCase):
    def setUp(self):
        self.values = dict(
            destination="Los Angeles",
            checkin="2026-09-17",
            checkout="2026-09-20",
            adults="2",
            parking="on",
            type="home",
        )
        self.text = " | ".join(f"{key}={value}" for key, value in self.values.items())

    def test_matching_result_page_passes(self):
        validate_result(
            "http://127.0.0.1:8000/results?" + urlencode(self.values), self.text
        )

    def test_disabled_select_missing_from_submission_fails(self):
        del self.values["adults"]
        with self.assertRaises(AssertionError):
            validate_result(
                "http://127.0.0.1:8000/results?" + urlencode(self.values), self.text
            )

    def test_unsubmitted_form_cannot_pass_from_matching_query(self):
        with self.assertRaises(AssertionError):
            validate_result(
                "http://127.0.0.1:8000/?" + urlencode(self.values), self.text
            )

    def test_correct_url_with_wrong_result_dom_fails(self):
        with self.assertRaises(AssertionError):
            validate_result(
                "http://127.0.0.1:8000/results?" + urlencode(self.values), "Search"
            )

    def test_one_failed_batch_command_fails_entire_batch(self):
        with self.assertRaises(RuntimeError):
            require_success(
                [{"success": True}, {"success": False, "error": "not actionable"}]
            )

    def test_all_successful_batch_commands_pass(self):
        require_success([{"success": True}, {"success": True}])


if __name__ == "__main__":
    unittest.main()
