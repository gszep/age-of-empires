"""Unit tests for tools/run_import_tests.py (#378)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

TOOLS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TOOLS_DIR.parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from run_import_tests import default_jobs, discover_shards, iter_leaf_tests, resolve_jobs

RUNNER = TOOLS_DIR / "run_import_tests.py"


def _invoke_runner(*args: str, env_overrides: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env.pop("AOE2_TEST_IMPORT_JOBS", None)
    env.pop("AOE2_TEST_IMPORT_EXPECTED_SKIPS", None)
    env.pop("AOE2_TEST_IMPORT_TIMEOUT", None)
    if env_overrides:
        env.update(env_overrides)
    return subprocess.run(
        [sys.executable, str(RUNNER), *args],
        cwd=REPO_ROOT,
        env=env,
        text=True,
        capture_output=True,
        timeout=60,
    )


class RunImportTestsUnitTest(unittest.TestCase):
    def test_discovery_matches_unittest_discover_exactly(self):
        standard_suite = unittest.defaultTestLoader.discover(str(TOOLS_DIR), pattern="test_*.py")
        standard_ids = [test.id() for test in iter_leaf_tests(standard_suite)]
        discovered_ids, shards = discover_shards(TOOLS_DIR, pattern="test_*.py")

        self.assertEqual(len(discovered_ids), len(standard_ids))
        self.assertEqual(set(discovered_ids), set(standard_ids))

        planned_ids = [tid for shard in shards for tid in shard.test_ids]
        self.assertEqual(len(planned_ids), len(standard_ids))
        self.assertEqual(set(planned_ids), set(standard_ids))

        import_shards = [shard for shard in shards if shard.label.startswith((
            "test_import_content.", "test_import_ui.", "test_import_audio.",
            "test_import_sld.", "test_import_blends."))]
        self.assertGreaterEqual(len(import_shards), 10)
        self.assertEqual(shards[0].label, "test_arabia_biomes.ArabiaBiomeTest")

    def test_jobs_resolution_respects_env_and_cpu_ram_bounds(self):
        self.assertEqual(resolve_jobs(None, {"AOE2_TEST_IMPORT_JOBS": "1"}), 1)
        self.assertEqual(resolve_jobs(None, {"AOE2_TEST_IMPORT_JOBS": "6"}), 6)
        self.assertEqual(resolve_jobs(4, {"AOE2_TEST_IMPORT_JOBS": "1"}), 4)
        for bad in ("0", "-2", "abc"):
            with self.assertRaises(ValueError):
                resolve_jobs(None, {"AOE2_TEST_IMPORT_JOBS": bad})
        with self.assertRaises(ValueError):
            resolve_jobs(0, {})

        self.assertEqual(default_jobs(cpus=1, available_bytes=32 * 1024 ** 3), 1)
        self.assertEqual(default_jobs(cpus=4, available_bytes=32 * 1024 ** 3), 2)
        self.assertEqual(default_jobs(cpus=32, available_bytes=64 * 1024 ** 3), 10)
        self.assertEqual(default_jobs(cpus=32, available_bytes=5 * 1024 ** 3), 2)

    def test_forced_failure_exits_nonzero_with_full_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "test_alpha.py").write_text(
                textwrap.dedent(
                    """\
                    import unittest

                    class AlphaPassTest(unittest.TestCase):
                        def test_ok(self):
                            self.assertEqual(2 + 2, 4)

                    class AlphaFailTest(unittest.TestCase):
                        def test_boom(self):
                            self.assertEqual("actual", "expected")
                    """
                )
            )
            proc = _invoke_runner("--start-dir", str(root), "--jobs", "2")
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("FAIL: test_boom (test_alpha.AlphaFailTest.test_boom)", proc.stdout)
            self.assertIn("AssertionError: 'actual' != 'expected'", proc.stdout)
            self.assertIn("Ran 2 tests in ", proc.stdout)
            self.assertIn("FAILED (failures=1)", proc.stdout)

    def test_forced_worker_crash_exits_nonzero(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "test_crash.py").write_text(
                textwrap.dedent(
                    """\
                    import os
                    import time
                    import unittest

                    class HealthyTest(unittest.TestCase):
                        def test_healthy(self):
                            time.sleep(0.05)
                            self.assertTrue(True)

                    class CrashTest(unittest.TestCase):
                        def test_abrupt_exit(self):
                            os._exit(42)
                    """
                )
            )
            proc = _invoke_runner("--start-dir", str(root), "--jobs", "2")
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("ERROR:", proc.stdout)
            self.assertIn("FAILED", proc.stdout)

    def test_workers_get_isolated_tmpdirs_and_clean_up(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            records = root / "records"
            records.mkdir()
            suite_dir = root / "suite"
            suite_dir.mkdir()
            (suite_dir / "test_isolated_tmp.py").write_text(
                textwrap.dedent(
                    f"""\
                    import json
                    import os
                    from pathlib import Path
                    import tempfile
                    import time
                    import unittest

                    RECORDS = Path({str(records)!r})

                    def _probe(name: str):
                        tmpdir = Path(tempfile.gettempdir())
                        assert os.environ["TMPDIR"] == str(tmpdir)
                        # Fixed filename with exclusive creation must never collide across workers.
                        marker = tmpdir / "fixed_collision_probe.txt"
                        with marker.open("x") as handle:
                            handle.write(name)
                        try:
                            time.sleep(0.2)
                            assert marker.read_text() == name
                        finally:
                            marker.unlink()
                        (RECORDS / f"{{name}}.json").write_text(
                            json.dumps({{"pid": os.getpid(), "tmpdir": str(tmpdir)}})
                        )

                    class FirstWorkerTest(unittest.TestCase):
                        def test_first(self):
                            _probe("first")

                    class SecondWorkerTest(unittest.TestCase):
                        def test_second(self):
                            _probe("second")
                    """
                )
            )
            summary_path = root / "summary.json"
            proc = _invoke_runner(
                "--start-dir",
                str(suite_dir),
                "--jobs",
                "2",
                "--json-out",
                str(summary_path),
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            first = json.loads((records / "first.json").read_text())
            second = json.loads((records / "second.json").read_text())
            self.assertNotEqual(first["pid"], second["pid"])
            self.assertNotEqual(first["tmpdir"], second["tmpdir"])
            self.assertNotEqual(Path(first["tmpdir"]).resolve(), Path(tempfile.gettempdir()).resolve())
            self.assertFalse(Path(first["tmpdir"]).exists())
            self.assertFalse(Path(second["tmpdir"]).exists())

    def test_single_process_and_parallel_modes_match_counts_and_skips(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            suite_dir = root / "suite"
            suite_dir.mkdir()
            (suite_dir / "test_parity_a.py").write_text(
                textwrap.dedent(
                    """\
                    import unittest

                    class MathShardTest(unittest.TestCase):
                        def test_add(self):
                            self.assertEqual(1 + 1, 2)

                        def test_mul(self):
                            self.assertEqual(3 * 4, 12)

                        @unittest.skip("intentional method skip")
                        def test_skipped_method(self):
                            self.fail("unreachable")

                    @unittest.skipUnless(False, "intentional class skip")
                    class WholeSkippedClassTest(unittest.TestCase):
                        def test_one(self):
                            self.fail("unreachable")

                        def test_two(self):
                            self.fail("unreachable")
                    """
                )
            )
            (suite_dir / "test_parity_b.py").write_text(
                textwrap.dedent(
                    """\
                    import unittest

                    class RuntimeSkipTest(unittest.TestCase):
                        def test_dynamic_skip(self):
                            self.skipTest("runtime skip reason")

                        def test_subtests_pass(self):
                            for value in (1, 2, 3):
                                with self.subTest(value=value):
                                    self.assertGreater(value, 0)
                    """
                )
            )
            serial_json = root / "serial.json"
            parallel_json = root / "parallel.json"
            serial = _invoke_runner(
                "--start-dir",
                str(suite_dir),
                "--expected-skips",
                "4",
                "--json-out",
                str(serial_json),
                env_overrides={"AOE2_TEST_IMPORT_JOBS": "1"},
            )
            parallel = _invoke_runner(
                "--start-dir",
                str(suite_dir),
                "--expected-skips",
                "4",
                "--json-out",
                str(parallel_json),
                env_overrides={"AOE2_TEST_IMPORT_JOBS": "3"},
            )
            self.assertEqual(serial.returncode, 0, serial.stdout + serial.stderr)
            self.assertEqual(parallel.returncode, 0, parallel.stdout + parallel.stderr)
            self.assertIn("Ran 7 tests in ", serial.stdout)
            self.assertIn("OK (skipped=4)", serial.stdout)
            self.assertIn("Ran 7 tests in ", parallel.stdout)
            self.assertIn("OK (skipped=4)", parallel.stdout)

            s_data = json.loads(serial_json.read_text())
            p_data = json.loads(parallel_json.read_text())
            self.assertEqual(s_data["jobs"], 1)
            self.assertEqual(p_data["jobs"], 3)
            for key in ("ok", "discovered", "shards", "tests_run", "failures", "errors", "skipped"):
                self.assertEqual(s_data[key], p_data[key], key)
            self.assertEqual(s_data["tests_run"], 7)
            self.assertEqual(len(s_data["skipped"]), 4)

    def test_broken_module_import_and_skip_mismatch_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad_dir = root / "broken"
            bad_dir.mkdir()
            (bad_dir / "test_broken_syntax.py").write_text("def broken(:\n")
            broken = _invoke_runner("--start-dir", str(bad_dir), "--jobs", "2")
            self.assertNotEqual(broken.returncode, 0)
            self.assertIn("FAILED (errors=1)", broken.stdout)

            skip_dir = root / "skips"
            skip_dir.mkdir()
            (skip_dir / "test_one_skip.py").write_text(
                textwrap.dedent(
                    """\
                    import unittest

                    class OneSkipTest(unittest.TestCase):
                        @unittest.skip("only one")
                        def test_skip(self):
                            pass
                    """
                )
            )
            mismatch = _invoke_runner("--start-dir", str(skip_dir), "--expected-skips", "0")
            self.assertNotEqual(mismatch.returncode, 0)
            self.assertIn("skip-parity", mismatch.stdout)
            self.assertIn("FAILED (errors=1, skipped=1)", mismatch.stdout)


if __name__ == "__main__":
    unittest.main()
