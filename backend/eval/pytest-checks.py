"""Select existing knowledge and travel checks and retain their pytest outcomes."""

import json
import sys
from pathlib import Path

import pytest


class Checks:
    def __init__(self, selectors):
        self.selectors = set(selectors)
        self.results = {}

    def pytest_collection_modifyitems(self, config, items):
        skipped = [item for item in items if item.nodeid not in self.selectors]
        config.hook.pytest_deselected(items=skipped)
        items[:] = [item for item in items if item.nodeid in self.selectors]

    @pytest.hookimpl(wrapper=True)
    def pytest_runtest_makereport(self, call):
        report = yield
        if report.failed:
            assertion = call.excinfo and call.excinfo.errisinstance((AssertionError, pytest.fail.Exception))
            status = "fail" if assertion and report.when == "call" else "error"
            self.results[report.nodeid] = {"status": status}
        elif report.skipped:
            if self.results.get(report.nodeid, {}).get("status") not in {"fail", "error"}:
                self.results[report.nodeid] = {"status": "pending", "reason": "skipped"}
        elif report.when == "call":
            self.results.setdefault(report.nodeid, {"status": "pass"})
        return report


def main(output, *selectors):
    output = Path(output)
    checks = Checks(selectors)
    files = sorted({selector.split("::")[0] for selector in selectors})
    files = [file for file in files if Path(file).is_file()]
    code = pytest.main(
        ["-vv", "-p", "no:cacheprovider", "--basetemp", str(output.parent / "pytest"), *files],
        plugins=[checks],
    ) if files else pytest.ExitCode.NO_TESTS_COLLECTED
    output.write_text(json.dumps(checks.results), encoding="utf-8")
    return int(code)


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
