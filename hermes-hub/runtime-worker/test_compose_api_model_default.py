"""The api_server platform's session default must stay a company-paid model.

The container reads API_SERVER_MODEL_NAME (compose environment) as its
session default model, with HIGHER priority than config.yaml model.default.
When it defaulted to deepseek-v4-flash, every model-less Auto chat on a
company-paid route 400'd against the Codex upstream.
"""

from __future__ import annotations

import pathlib
import unittest


COMPANY_MODEL = "openai-codex/gpt-5.6-terra"
INFRA_DIR = pathlib.Path(__file__).resolve().parents[1] / "infra" / "runtime"


class ComposeApiModelDefaultTests(unittest.TestCase):
    def test_personal_compose_defaults_to_company_model(self) -> None:
        text = (INFRA_DIR / "compose.personal.yaml").read_text(encoding="utf-8")
        line = next(line for line in text.splitlines() if "API_SERVER_MODEL_NAME" in line)
        self.assertIn(f"${{HERMES_API_SERVER_MODEL_NAME:-{COMPANY_MODEL}}}", line)
        self.assertNotIn("deepseek-v4-flash", line)

    def test_employee_and_pilot_composes_agree(self) -> None:
        for name in ("compose.employee.yaml", "compose.pilot.yaml", "compose.pilot.hardened-current.yaml"):
            text = (INFRA_DIR / name).read_text(encoding="utf-8")
            line = next(line for line in text.splitlines() if "API_SERVER_MODEL_NAME" in line)
            self.assertIn(f"${{HERMES_API_SERVER_MODEL_NAME:-{COMPANY_MODEL}}}", line)


if __name__ == "__main__":
    unittest.main()
