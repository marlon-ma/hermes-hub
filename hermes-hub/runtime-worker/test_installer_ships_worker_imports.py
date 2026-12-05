"""install-runtime-worker.sh must ship every local module the worker imports.

2026-09-04: a new top-level import (job_hunt_job, which in turn imports the
job_hunt package) landed in hermes_runtime_worker.py without an install line.
The release replaced the worker file, the import failed, and both
hermes-runtime-worker and hermes-connection-broker crash-looped until the
files were copied by hand. This test makes that impossible to ship again:
every `from X import` / `import X` at the top of the worker (and, transitively,
of the local modules it imports) that resolves to a runtime-worker/X.py file
or a runtime-worker/X/ package must be referenced by the installer.
"""

from __future__ import annotations

import pathlib
import re
import unittest

HERE = pathlib.Path(__file__).resolve().parent
INSTALLER = (HERE / "install-runtime-worker.sh").read_text(encoding="utf-8")
IMPORT_RE = re.compile(
    r"^\s*(?:from\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z0-9_.]+)?\s+import|import\s+([A-Za-z_][A-Za-z0-9_]*)\b)",
    re.MULTILINE,
)


def local_imports(source: pathlib.Path, seen: set[str]) -> set[str]:
    """Names of runtime-worker modules/packages reachable from `source`."""
    found: set[str] = set()
    for match in IMPORT_RE.finditer(source.read_text(encoding="utf-8")):
        name = match.group(1) or match.group(2)
        if name in seen:
            continue
        module = HERE / f"{name}.py"
        package = HERE / name / "__init__.py"
        if module.is_file():
            seen.add(name)
            found.add(name)
            found |= local_imports(module, seen)
        elif package.is_file():
            seen.add(name)
            found.add(name)
            for member in sorted(package.parent.glob("*.py")):
                found |= local_imports(member, seen)
    return found


def installer_ships(name: str) -> bool:
    if (HERE / name).is_dir():
        return f"runtime-worker/{name}/" in INSTALLER
    return f"runtime-worker/{name}.py" in INSTALLER


class InstallerShipsWorkerImports(unittest.TestCase):
    def test_every_local_module_the_worker_imports_is_installed(self) -> None:
        needed = local_imports(HERE / "hermes_runtime_worker.py", set())
        self.assertLessEqual({"job_hunt_job", "job_hunt"}, needed)
        missing = sorted(name for name in needed if not installer_ships(name))
        self.assertEqual(missing, [], f"install-runtime-worker.sh does not ship: {missing}")

    def test_the_broker_imports_are_covered_too(self) -> None:
        needed = local_imports(HERE / "connection_broker.py", set())
        missing = sorted(name for name in needed if not installer_ships(name))
        self.assertEqual(missing, [], f"install-runtime-worker.sh does not ship: {missing}")


if __name__ == "__main__":
    unittest.main()
