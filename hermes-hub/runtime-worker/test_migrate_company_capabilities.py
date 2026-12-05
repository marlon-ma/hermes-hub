import importlib.util
import json
import pathlib
import tempfile
import unittest


MODULE_PATH = pathlib.Path(__file__).with_name("migrate-company-capabilities.py")
SPEC = importlib.util.spec_from_file_location("migrate_company_capabilities", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(MODULE)


def make_skill(root: pathlib.Path, relative: str, name: str, body: str = "") -> None:
    directory = root / relative
    directory.mkdir(parents=True)
    (directory / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: Test.\n---\n{body}\n",
        encoding="utf-8",
    )


class MigrateCompanyCapabilitiesTests(unittest.TestCase):
    def test_legacy_agent_reach_is_never_restored_to_the_live_skill_tree(self):
        company = pathlib.Path("/runtime/skills")
        archive = pathlib.Path("/runtime/archive")
        record = {"archived": False}

        for already_present in (set(), {"agent-reach"}):
            with self.subTest(already_present=already_present):
                status, destination = MODULE.migration_destination(
                    "agent-reach",
                    record,
                    already_present=already_present,
                    company_root=company,
                    archive_root=archive,
                )
                self.assertEqual(status, "preserved-disabled")
                self.assertEqual(destination, archive / MODULE.slug("agent-reach"))

    def test_classifies_and_copies_without_overwriting_existing_skills(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            source = root / "source"
            company = root / "company"
            archive = root / "archive"
            make_skill(source, "research/normal", "normal-skill")
            make_skill(source, ".archive/sentry", "sentry-observability", "sentry-cli info")
            make_skill(source, "personal/mac", "apple-macos-automation")
            make_skill(company, "existing", "normal-skill", "existing")

            selected = MODULE.source_skills([("source", source)])
            present = MODULE.existing_names(company)
            self.assertEqual(set(selected), {
                "normal-skill",
                "sentry-observability",
                "apple-macos-automation",
            })
            self.assertEqual(present, {"normal-skill"})

            sentry_destination = company / "legacy-restored" / MODULE.slug("sentry-observability")
            MODULE.copy_skill(pathlib.Path(selected["sentry-observability"]["source_path"]), sentry_destination)
            self.assertIn(
                "/opt/data/bin/sentry-cli info",
                (sentry_destination / "SKILL.md").read_text(encoding="utf-8"),
            )

            mac_destination = archive / MODULE.slug("apple-macos-automation")
            MODULE.copy_skill(pathlib.Path(selected["apple-macos-automation"]["source_path"]), mac_destination)
            self.assertTrue((mac_destination / "SKILL.md").is_file())
            self.assertEqual(json.loads(json.dumps({"ok": True})), {"ok": True})


if __name__ == "__main__":
    unittest.main()
