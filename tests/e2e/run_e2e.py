#!/usr/bin/env python3
"""Tiered CLI runner for Stride50 opaque-box E2E tests.

Usage examples:
    python3 tests/e2e/run_e2e.py --tier 1
    python3 tests/e2e/run_e2e.py --tier 2
    python3 tests/e2e/run_e2e.py --tier 3
    python3 tests/e2e/run_e2e.py --tier 4
    python3 tests/e2e/run_e2e.py --tier 5
    python3 tests/e2e/run_e2e.py --tier all --failfast
    python3 tests/e2e/run_e2e.py --tier all --list
    BASE_URL=http://127.0.0.1:3000 python3 tests/e2e/run_e2e.py --tier all
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path
import sys
import time
import unittest
from typing import Iterable, Sequence

# Ensure tests/e2e/ is on sys.path so `import harness` resolves to a single
# module instance regardless of invocation style (unittest discover, script, -m).
_E2E_DIR = str(Path(__file__).resolve().parent)
if _E2E_DIR not in sys.path:
    sys.path.insert(0, _E2E_DIR)

import harness  # noqa: E402


TIER_MODULES: dict[str, tuple[str, str]] = {
    "1": ("Tier 1: Features (F1-F8)", "test_tier1_features"),
    "2": ("Tier 2: Boundaries & Media Integrity (F1-F8)", "test_tier2_boundaries"),
    "3": ("Tier 3: Cross-Feature Combinations", "test_tier3_combinations"),
    "4": ("Tier 4: Marathon Runner Scenarios", "test_tier4_scenarios"),
    "5": ("Tier 5: White-Box Adversarial Hardening", "test_tier5_adversarial"),
}


@dataclass
class TierSummary:
    tier: str
    label: str
    module: str
    run: int
    passed: int
    failed: int
    errors: int
    skipped: int
    elapsed_seconds: float
    filtered_empty: bool = False

    @property
    def ok(self) -> bool:
        if self.filtered_empty:
            return True
        return self.run > 0 and self.failed == 0 and self.errors == 0 and self.skipped == 0


def iter_test_cases(suite: unittest.TestSuite) -> Iterable[unittest.TestCase]:
    """Yield every individual TestCase contained in a nested TestSuite."""
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from iter_test_cases(item)
        else:
            yield item


def load_tier_suite(module_name: str, pattern: str | None = None) -> unittest.TestSuite:
    """Load a single tier module via unittest.TestLoader with optional -k filter."""
    loader = unittest.TestLoader()
    if pattern:
        pat = pattern if ("*" in pattern or "?" in pattern) else f"*{pattern}*"
        loader.testNamePatterns = [pat]
    return loader.loadTestsFromName(module_name)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="run_e2e.py",
        description="Run Stride50 E2E tests by tier (1, 2, 3, 4, 5, or all).",
    )
    parser.add_argument(
        "--tier",
        choices=("1", "2", "3", "4", "5", "all"),
        default="all",
        help="Tier to run (default: all).",
    )
    verbosity_group = parser.add_mutually_exclusive_group()
    verbosity_group.add_argument(
        "-v",
        "--verbose",
        action="store_true",
        help="Verbose test output (verbosity=2, default).",
    )
    verbosity_group.add_argument(
        "-q",
        "--quiet",
        action="store_true",
        help="Quiet test output (verbosity=1).",
    )
    parser.add_argument(
        "-f",
        "--failfast",
        action="store_true",
        help="Stop on the first failure/error and skip remaining tiers.",
    )
    parser.add_argument(
        "-k",
        dest="pattern",
        default=None,
        help="Only run test methods/classes matching this substring or glob pattern.",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        dest="list_only",
        help="Discover and print test IDs and counts per tier without launching server/browsers.",
    )
    return parser


def resolve_tiers(tier_arg: str) -> list[str]:
    if tier_arg == "all":
        return list(TIER_MODULES.keys())
    return [tier_arg]


def print_summary_table(summaries: list[TierSummary]) -> None:
    print("\n" + "=" * 96)
    print("STRIDE50 E2E SUMMARY")
    print("=" * 96)
    header = (
        f"{'Tier':<48} {'Run':>5} {'Pass':>5} {'Fail':>5} {'Err':>5} {'Skip':>5} {'Time':>7} {'Status':>7}"
    )
    print(header)
    print("-" * 96)
    total_run = total_pass = total_fail = total_err = total_skip = 0
    total_time = 0.0
    for s in summaries:
        total_run += s.run
        total_pass += s.passed
        total_fail += s.failed
        total_err += s.errors
        total_skip += s.skipped
        total_time += s.elapsed_seconds
        status = "SKIP" if s.filtered_empty else ("PASS" if s.ok else "FAIL")
        print(
            f"{s.label:<48} {s.run:>5} {s.passed:>5} {s.failed:>5} "
            f"{s.errors:>5} {s.skipped:>5} {s.elapsed_seconds:>6.1f}s {status:>7}"
        )
    print("-" * 96)
    grand_ok = total_run > 0 and total_fail == 0 and total_err == 0 and total_skip == 0
    print(
        f"{'TOTAL':<48} {total_run:>5} {total_pass:>5} {total_fail:>5} "
        f"{total_err:>5} {total_skip:>5} {total_time:>6.1f}s {'PASS' if grand_ok else 'FAIL':>7}"
    )
    print("=" * 96)


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    tiers = resolve_tiers(args.tier)

    if args.list_only:
        grand_total = 0
        for tier in tiers:
            label, mod_name = TIER_MODULES[tier]
            suite = load_tier_suite(mod_name, pattern=args.pattern)
            cases = list(iter_test_cases(suite))
            print(f"\n[{label}] ({mod_name}) — {len(cases)} tests")
            for tc in cases:
                print(f"  {tc.id()}")
            grand_total += len(cases)
        print(f"\nTotal discovered tests: {grand_total}")
        return 0

    verbosity = 1 if args.quiet else 2
    summaries: list[TierSummary] = []

    try:
        for tier in tiers:
            label, mod_name = TIER_MODULES[tier]
            suite = load_tier_suite(mod_name, pattern=args.pattern)
            count = suite.countTestCases()
            if args.pattern and count == 0:
                summaries.append(
                    TierSummary(
                        tier=tier,
                        label=label,
                        module=mod_name,
                        run=0,
                        passed=0,
                        failed=0,
                        errors=0,
                        skipped=0,
                        elapsed_seconds=0.0,
                        filtered_empty=True,
                    )
                )
                continue
            print(f"\n>>> Running {label} ({mod_name}, {count} tests) <<<", flush=True)
            t0 = time.monotonic()
            runner = unittest.TextTestRunner(
                verbosity=verbosity,
                failfast=args.failfast,
                stream=sys.stdout,
            )
            result = runner.run(suite)
            elapsed = time.monotonic() - t0
            failed = len(result.failures)
            errors = len(result.errors)
            skipped = len(result.skipped)
            passed = max(0, result.testsRun - failed - errors - skipped)
            summary = TierSummary(
                tier=tier,
                label=label,
                module=mod_name,
                run=result.testsRun,
                passed=passed,
                failed=failed,
                errors=errors,
                skipped=skipped,
                elapsed_seconds=elapsed,
            )
            summaries.append(summary)
            if args.failfast and not summary.ok:
                break
    finally:
        harness.shutdown_shared_resources()

    print_summary_table(summaries)
    total_run = sum(s.run for s in summaries)
    total_fail = sum(s.failed for s in summaries)
    total_err = sum(s.errors for s in summaries)
    total_skip = sum(s.skipped for s in summaries)
    return 0 if (total_run > 0 and total_fail == 0 and total_err == 0 and total_skip == 0) else 1


if __name__ == "__main__":
    raise SystemExit(main())
