import unittest

from jev_decisions.contract import ContractError, is_uncertain, normalize_request, normalize_response


def questions() -> dict:
    return {
        "urgent": {"type": "noul", "instructions": "Does this need attention today?"},
        "owner": {
            "type": "choice",
            "instructions": "Which team owns this?",
            "criteria": {"billing": "Invoices and refunds", "platform": "Outages"},
        },
        "impact": {
            "type": "score",
            "instructions": "Rate the impact.",
            "criteria": ["None", "Limited", "Broad"],
        },
    }


class NormalizeRequestTests(unittest.TestCase):
    def test_accepts_all_three_primitives(self) -> None:
        request = normalize_request({"ticket": "Payments fail"}, questions())
        self.assertEqual(request["model"], "jev-latest")
        self.assertEqual(set(request["questions"]), {"urgent", "owner", "impact"})
        self.assertEqual(request["questions"]["impact"]["criteria"], ["None", "Limited", "Broad"])

    def test_rejects_unknown_type_and_bad_names(self) -> None:
        with self.assertRaises(ContractError) as caught:
            normalize_request("x", {"q": {"type": "essay", "instructions": "write"}})
        self.assertEqual(caught.exception.code, "invalid_question")
        with self.assertRaises(ContractError):
            normalize_request("x", {"bad name": {"type": "noul", "instructions": "?"}})

    def test_choice_needs_two_to_255_options_and_score_two_to_ten_levels(self) -> None:
        with self.assertRaises(ContractError):
            normalize_request("x", {"q": {"type": "choice", "instructions": "?", "criteria": {"only": "one"}}})
        with self.assertRaises(ContractError):
            normalize_request("x", {"q": {"type": "score", "instructions": "?", "criteria": ["one"]}})
        with self.assertRaises(ContractError):
            normalize_request("x", {"q": {"type": "score", "instructions": "?", "criteria": [str(i) for i in range(11)]}})

    def test_noul_takes_no_criteria(self) -> None:
        with self.assertRaises(ContractError):
            normalize_request("x", {"q": {"type": "noul", "instructions": "?", "criteria": {"a": "b"}}})

    def test_state_size_and_question_count_are_bounded(self) -> None:
        with self.assertRaises(ContractError) as caught:
            normalize_request("x" * 40_000, {"q": {"type": "noul", "instructions": "?"}})
        self.assertEqual(caught.exception.code, "state_too_large")
        too_many = {f"q{i}": {"type": "noul", "instructions": "?"} for i in range(17)}
        with self.assertRaises(ContractError):
            normalize_request("x", too_many)

    def test_model_id_is_sanitized(self) -> None:
        with self.assertRaises(ContractError) as caught:
            normalize_request("x", {"q": {"type": "noul", "instructions": "?"}}, model="jev latest;rm")
        self.assertEqual(caught.exception.code, "invalid_model")


class NormalizeResponseTests(unittest.TestCase):
    def setUp(self) -> None:
        self.asked = normalize_request("evidence", questions())["questions"]

    def test_valid_response_passes_calibration_fields_through(self) -> None:
        payload = {
            "model": "jev-1.13",
            "answers": {
                "urgent": {"type": "noul", "noul": 0.91},
                "owner": {"type": "choice", "choice": "platform", "confidence": 0.82,
                          "probabilities": {"billing": 0.18, "platform": 0.82}},
                "impact": {"type": "score", "score": 1.7, "confidence": 0.55, "legend": {"0": "None"}},
            },
            "usage": {"input_tokens": 120, "output_tokens": 3},
        }
        result = normalize_response(payload, self.asked)
        self.assertEqual(result["model"], "jev-1.13")
        self.assertEqual(result["answers"]["owner"]["probabilities"]["platform"], 0.82)
        self.assertEqual(result["answers"]["impact"]["legend"], {"0": "None"})
        self.assertEqual(result["usage"], {"input_tokens": 120, "output_tokens": 3})

    def test_choice_outside_criteria_is_a_contract_error(self) -> None:
        payload = {"answers": {
            "urgent": {"noul": 0.5},
            "owner": {"choice": "sales"},
            "impact": {"score": 1},
        }}
        with self.assertRaises(ContractError) as caught:
            normalize_response(payload, self.asked)
        self.assertEqual(caught.exception.code, "contract_error")

    def test_missing_answer_and_out_of_range_values_fail(self) -> None:
        with self.assertRaises(ContractError):
            normalize_response({"answers": {"urgent": {"noul": 0.5}}}, self.asked)
        payload = {"answers": {"urgent": {"noul": 1.5}, "owner": {"choice": "billing"}, "impact": {"score": 1}}}
        with self.assertRaises(ContractError):
            normalize_response(payload, self.asked)
        payload = {"answers": {"urgent": {"noul": 0.5}, "owner": {"choice": "billing"}, "impact": {"score": 3}}}
        with self.assertRaises(ContractError):
            normalize_response(payload, self.asked)


class UncertaintyTests(unittest.TestCase):
    def test_noul_near_half_is_uncertain(self) -> None:
        self.assertTrue(is_uncertain({"type": "noul", "noul": 0.55}, review_threshold=0.6))
        self.assertFalse(is_uncertain({"type": "noul", "noul": 0.9}, review_threshold=0.6))

    def test_choice_without_confidence_is_uncertain(self) -> None:
        self.assertTrue(is_uncertain({"type": "choice", "choice": "a"}, review_threshold=0.6))
        self.assertFalse(is_uncertain({"type": "choice", "choice": "a", "confidence": 0.7}, review_threshold=0.6))
        self.assertTrue(is_uncertain({"type": "score", "score": 1.0, "confidence": 0.3}, review_threshold=0.6))


if __name__ == "__main__":
    unittest.main()
