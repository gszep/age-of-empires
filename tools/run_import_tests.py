#!/usr/bin/env python3
"""Parallel stdlib unittest runner for tools/test_*.py (#378).

Discovers the exact same suite as `python -m unittest discover -s tools -p 'test_*.py'`,
warms read-only shared DAT/content @lru_cache fixtures once before forking on
POSIX so workers inherit them copy-on-write, shards by TestCase class across
isolated worker processes (each with its own TMPDIR / tempfile.tempdir), and
fails closed on any discovery error, count/skip mismatch, failure, timeout, or
worker crash.
"""
from __future__ import annotations

import argparse
from concurrent.futures import FIRST_COMPLETED, Future, ProcessPoolExecutor, wait
from concurrent.futures.process import BrokenProcessPool
import contextlib
from dataclasses import dataclass
import importlib
import io
import json
import multiprocessing
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import time
import traceback
import unittest

# Multi-asset integration suites that do heavy work beyond the shared DAT/content
# cache (e.g. ArabiaBiomeTest has only 2 methods yet converts 17 2x DDS terrain
# sheets; UiImportIntegrationTest re-runs the UI stage for its reorder-determinism
# gate; AudioImportIntegrationTest decodes full music streams for its
# byte-identity gate). Launching them in wave 1 prevents tail
# stragglers while preserving TestCase-class sharding.
HEAVY_SHARD_PRIORITY: dict[str, int] = {
    "test_arabia_biomes.ArabiaBiomeTest": 1000,
    "test_import_ui.UiImportIntegrationTest": 900,
    "test_import_content.ContentImportIntegrationTest": 800,
    "test_import_audio.AudioImportIntegrationTest": 700,
    "test_building_roster.BuildingRosterTest": 600,
    "test_inca.IncaImportTest": 500,
    "test_sdf_font.OwnedSdfFontTest": 400,
}

# Split stage modules whose shards read the shared DAT/content cache warmed
# before forking (#378). The synthetic sld/blends modules never touch it.
SHARED_CACHE_MODULES = {"test_import_content", "test_import_ui", "test_import_audio"}


class DiscoveryError(RuntimeError):
    """Raised when unittest discovery fails or loses test parity."""


@dataclass(frozen=True)
class Shard:
    label: str
    targets: tuple[tuple[str, str, tuple[str, ...]], ...]

    @property
    def test_count(self) -> int:
        return sum(len(methods) for _, _, methods in self.targets)

    @property
    def test_ids(self) -> list[str]:
        return [
            f"{module}.{qualname}.{method}"
            for module, qualname, methods in self.targets
            for method in methods
        ]


@dataclass(frozen=True)
class ShardResult:
    label: str
    pid: int
    tmpdir: str
    seconds: float
    tests_run: int
    failures: tuple[tuple[str, str], ...]
    errors: tuple[tuple[str, str], ...]
    skipped: tuple[tuple[str, str], ...]
    expected_failures: int
    unexpected_successes: tuple[str, ...]
    output: str

    @property
    def ok(self) -> bool:
        return not self.failures and not self.errors and not self.unexpected_successes


def _available_memory_bytes() -> int | None:
    available: int | None = None
    meminfo = Path("/proc/meminfo")
    if meminfo.is_file():
        try:
            for line in meminfo.read_text().splitlines():
                if line.startswith("MemAvailable:"):
                    available = int(line.split()[1]) * 1024
                    break
        except (OSError, ValueError, IndexError):
            pass
    if available is None:
        try:
            available = os.sysconf("SC_AVPHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")
        except (AttributeError, OSError, ValueError):
            return None
    try:
        limit = Path("/sys/fs/cgroup/memory.max")
        current = Path("/sys/fs/cgroup/memory.current")
        if limit.is_file() and current.is_file() and limit.read_text().strip() != "max":
            cgroup_free = max(0, int(limit.read_text()) - int(current.read_text()))
            available = min(available, cgroup_free)
    except (OSError, ValueError):
        pass
    return available


def default_jobs(cpus: int | None = None, available_bytes: int | None = None) -> int:
    """CPU- and RAM-aware worker count (2 GiB budget per worker, capped at 10)."""
    if cpus is None:
        cpus = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)
    cpus = max(1, cpus)
    cpu_target = 1 if cpus <= 1 else min(10, max(2, cpus // 2))
    if available_bytes is None:
        available_bytes = _available_memory_bytes()
    if available_bytes is None:
        return min(4, cpu_target)
    ram_cap = max(1, available_bytes // (2 * 1024 ** 3))
    return max(1, min(cpu_target, ram_cap))


def resolve_jobs(cli_jobs: int | None = None, env: dict[str, str] | None = None) -> int:
    source = os.environ if env is None else env
    if cli_jobs is not None:
        if cli_jobs < 1:
            raise ValueError(f"--jobs must be a positive integer, got {cli_jobs}")
        return cli_jobs
    raw = source.get("AOE2_TEST_IMPORT_JOBS", "").strip()
    if raw:
        try:
            parsed = int(raw)
        except ValueError as exc:
            raise ValueError(f"AOE2_TEST_IMPORT_JOBS must be a positive integer, got {raw!r}") from exc
        if parsed < 1:
            raise ValueError(f"AOE2_TEST_IMPORT_JOBS must be a positive integer, got {parsed}")
        return parsed
    return default_jobs()


def iter_leaf_tests(suite: unittest.TestSuite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from iter_leaf_tests(item)
        else:
            yield item


def discover_shards(
    start_dir: Path | str = "tools",
    pattern: str = "test_*.py",
    top_level_dir: Path | str | None = None,
) -> tuple[list[str], list[Shard]]:
    start_path = Path(start_dir)
    if not start_path.is_dir():
        raise DiscoveryError(f"Start directory does not exist: {start_path}")
    loader = unittest.TestLoader()
    top_arg = str(top_level_dir) if top_level_dir is not None else None
    suite = loader.discover(start_dir=str(start_path), pattern=pattern, top_level_dir=top_arg)
    if loader.errors:
        raise DiscoveryError("\n\n".join(loader.errors))

    leaf_tests = list(iter_leaf_tests(suite))
    if not leaf_tests:
        raise DiscoveryError(f"No tests discovered in {start_path} matching {pattern!r}")

    discovered_ids: list[str] = []
    by_module: dict[str, dict[str, list[str]]] = {}
    for test in leaf_tests:
        cls = test.__class__
        if cls.__module__ == "unittest.loader":
            probe = unittest.TestResult()
            test.run(probe)
            details = "\n".join(tb for _, tb in (*probe.errors, *probe.failures)) or repr(test)
            raise DiscoveryError(details)
        if not isinstance(test, unittest.TestCase):
            raise DiscoveryError(f"Unsupported non-TestCase test object: {test!r}")
        method = getattr(test, "_testMethodName", None)
        if not isinstance(method, str) or not method:
            raise DiscoveryError(f"TestCase without method name: {test!r}")
        test_id = test.id()
        expected_id = f"{cls.__module__}.{cls.__qualname__}.{method}"
        if test_id != expected_id:
            raise DiscoveryError(f"Non-addressable test id {test_id!r} (expected {expected_id!r})")
        discovered_ids.append(test_id)
        by_module.setdefault(cls.__module__, {}).setdefault(cls.__qualname__, []).append(method)

    if len(set(discovered_ids)) != len(discovered_ids):
        raise DiscoveryError("Duplicate test IDs discovered")

    shards: list[Shard] = []
    for module_name, classes in by_module.items():
        mod = sys.modules.get(module_name)
        has_module_hooks = mod is not None and (
            hasattr(mod, "setUpModule") or hasattr(mod, "tearDownModule")
        )
        if has_module_hooks:
            targets = tuple(
                (module_name, qualname, tuple(methods))
                for qualname, methods in classes.items()
            )
            shards.append(Shard(label=module_name, targets=targets))
        else:
            for qualname, methods in classes.items():
                shards.append(
                    Shard(
                        label=f"{module_name}.{qualname}",
                        targets=((module_name, qualname, tuple(methods)),),
                    )
                )

    planned_ids = [tid for shard in shards for tid in shard.test_ids]
    if len(planned_ids) != len(discovered_ids) or set(planned_ids) != set(discovered_ids):
        raise DiscoveryError(
            f"Shard parity mismatch: discovered {len(discovered_ids)} tests, planned {len(planned_ids)}"
        )

    shards.sort(
        key=lambda shard: (
            -HEAVY_SHARD_PRIORITY.get(shard.label, 0),
            -shard.test_count,
            shard.label,
        )
    )
    return discovered_ids, shards


class _ShardTestResult(unittest.TestResult):
    def __init__(self) -> None:
        super().__init__()
        self.failure_records: list[tuple[str, str]] = []
        self.error_records: list[tuple[str, str]] = []
        self.skip_records: list[tuple[str, str]] = []
        self.expected_failure_count = 0
        self.unexpected_success_records: list[str] = []

    def addFailure(self, test, err) -> None:  # type: ignore[override]
        super().addFailure(test, err)
        self.failure_records.append((str(test), self._exc_info_to_string(err, test)))

    def addError(self, test, err) -> None:  # type: ignore[override]
        super().addError(test, err)
        self.error_records.append((str(test), self._exc_info_to_string(err, test)))

    def addSkip(self, test, reason: str) -> None:  # type: ignore[override]
        super().addSkip(test, reason)
        test_id = test.id() if hasattr(test, "id") else str(test)
        self.skip_records.append((test_id, reason))

    def addExpectedFailure(self, test, err) -> None:  # type: ignore[override]
        super().addExpectedFailure(test, err)
        self.expected_failure_count += 1

    def addUnexpectedSuccess(self, test) -> None:  # type: ignore[override]
        super().addUnexpectedSuccess(test)
        self.unexpected_success_records.append(str(test))

    def addSubTest(self, test, subtest, err) -> None:  # type: ignore[override]
        super().addSubTest(test, subtest, err)
        if err is not None:
            record = (str(subtest), self._exc_info_to_string(err, test))
            if issubclass(err[0], test.failureException):
                self.failure_records.append(record)
            else:
                self.error_records.append(record)


def _apply_worker_tmpdir(worker_tmp: Path) -> None:
    worker_tmp.mkdir(parents=True, exist_ok=True)
    tmp_str = str(worker_tmp)
    for key in ("TMPDIR", "TEMP", "TMP"):
        os.environ[key] = tmp_str
    tempfile.tempdir = tmp_str


@contextlib.contextmanager
def _isolated_tempdir(worker_tmp: Path):
    saved_env = {key: os.environ.get(key) for key in ("TMPDIR", "TEMP", "TMP")}
    saved_tempdir = tempfile.tempdir
    _apply_worker_tmpdir(worker_tmp)
    try:
        yield
    finally:
        for key, value in saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        tempfile.tempdir = saved_tempdir


def _init_worker(top_dir: str, tmp_root: str) -> None:
    if top_dir not in sys.path:
        sys.path.insert(0, top_dir)
    _apply_worker_tmpdir(Path(tmp_root) / f"worker-{os.getpid()}")


def _resolve_class(module_name: str, qualname: str) -> type[unittest.TestCase]:
    mod = importlib.import_module(module_name)
    obj: object = mod
    for part in qualname.split("."):
        obj = getattr(obj, part)
    if not isinstance(obj, type) or not issubclass(obj, unittest.TestCase):
        raise TypeError(f"{module_name}.{qualname} is not a unittest.TestCase subclass")
    return obj


def _run_shard(shard: Shard) -> ShardResult:
    started = time.monotonic()
    buf = io.StringIO()
    result = _ShardTestResult()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            suite = unittest.TestSuite()
            for module_name, qualname, methods in shard.targets:
                cls = _resolve_class(module_name, qualname)
                for method in methods:
                    suite.addTest(cls(method))
            suite.run(result)
    except BaseException:
        result.error_records.append((shard.label, traceback.format_exc()))
    elapsed = time.monotonic() - started
    return ShardResult(
        label=shard.label,
        pid=os.getpid(),
        tmpdir=tempfile.gettempdir(),
        seconds=elapsed,
        tests_run=result.testsRun,
        failures=tuple(result.failure_records),
        errors=tuple(result.error_records),
        skipped=tuple(result.skip_records),
        expected_failures=result.expected_failure_count,
        unexpected_successes=tuple(result.unexpected_success_records),
        output=buf.getvalue(),
    )


def _warm_shared_caches_for_fork(shards: list[Shard], out) -> None:
    """Warm read-only @lru_cache fixtures once before fork so workers share them CoW.

    Without pre-fork warming, every worker re-parses the 50 MB DAT and re-hashes
    all SLD sources independently across 22 DAT test files. If warming raises,
    ignore it here so the individual shards execute and report exact tracebacks.
    """
    modules = {module for shard in shards for module, _, _ in shard.targets}
    if not modules & SHARED_CACHE_MODULES:
        return
    mod = sys.modules.get("_import_test_helpers")
    dat_path = getattr(mod, "DAT", None)
    if mod is None or not isinstance(dat_path, Path) or not dat_path.is_file():
        return
    warm_start = time.monotonic()
    try:
        mod._dat()
        mod.extracted_content()
    except BaseException:
        return
    print(
        f"Warmed shared DAT/content cache in {time.monotonic() - warm_start:.2f}s",
        file=out,
        flush=True,
    )


def _kill_pool_workers(executor: ProcessPoolExecutor) -> None:
    processes = getattr(executor, "_processes", None) or {}
    for proc in list(processes.values()):
        try:
            if proc.is_alive():
                proc.kill()
        except OSError:
            pass


def run_suite(
    start_dir: Path | str = "tools",
    pattern: str = "test_*.py",
    top_level_dir: Path | str | None = None,
    jobs: int | None = None,
    timeout: float = 600.0,
    expected_skips: int | None = None,
    stream=None,
) -> tuple[int, dict[str, object]]:
    out = sys.stderr if stream is None else stream
    started = time.monotonic()
    worker_count = resolve_jobs(jobs)
    if timeout <= 0:
        raise ValueError(f"--timeout must be positive, got {timeout}")

    try:
        discovered_ids, shards = discover_shards(start_dir, pattern, top_level_dir)
    except DiscoveryError as exc:
        print("======================================================================", file=out)
        print("ERROR: test discovery failed", file=out)
        print("----------------------------------------------------------------------", file=out)
        print(str(exc).rstrip(), file=out)
        print("----------------------------------------------------------------------", file=out)
        print("Ran 0 tests in 0.000s\n\nFAILED (errors=1)", file=out, flush=True)
        return 1, {"ok": False, "tests_run": 0, "discovered": 0, "skipped": [], "failures": 0, "errors": 1}

    effective_jobs = min(worker_count, len(shards))
    top_dir = str(Path(top_level_dir if top_level_dir is not None else start_dir).resolve())
    print(
        f"Discovered {len(discovered_ids)} tests across {len(shards)} shards (jobs={effective_jobs})",
        file=out,
        flush=True,
    )

    results: list[ShardResult] = []
    fatal_errors: list[tuple[str, str]] = []
    run_tmp = Path(tempfile.mkdtemp(prefix="aoe2-test-import-"))
    try:
        if effective_jobs == 1:
            if top_dir not in sys.path:
                sys.path.insert(0, top_dir)
            with _isolated_tempdir(run_tmp / f"worker-{os.getpid()}"):
                for idx, shard in enumerate(shards, 1):
                    shard_deadline = time.monotonic() + timeout
                    res = _run_shard(shard)
                    results.append(res)
                    if time.monotonic() > shard_deadline:
                        fatal_errors.append(
                            (shard.label, f"Shard {shard.label} exceeded timeout ({timeout:.1f}s)")
                        )
                    _print_shard_progress(out, idx, len(shards), shard, res)
        else:
            start_method = "fork" if "fork" in multiprocessing.get_all_start_methods() else "spawn"
            if start_method == "fork":
                _warm_shared_caches_for_fork(shards, out)
            ctx = multiprocessing.get_context(start_method)
            executor = ProcessPoolExecutor(
                max_workers=effective_jobs,
                mp_context=ctx,
                initializer=_init_worker,
                initargs=(top_dir, str(run_tmp)),
            )
            pending: dict[Future[ShardResult], Shard] = {}
            previous_sigint = signal.getsignal(signal.SIGINT)
            previous_sigterm = signal.getsignal(signal.SIGTERM)

            def _handle_signal(signum, _frame):
                _kill_pool_workers(executor)
                raise KeyboardInterrupt(f"Interrupted by signal {signum}")

            signal.signal(signal.SIGINT, _handle_signal)
            signal.signal(signal.SIGTERM, _handle_signal)
            try:
                for shard in shards:
                    pending[executor.submit(_run_shard, shard)] = shard
                deadline = started + timeout
                completed_count = 0
                while pending:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        unfinished = ", ".join(s.label for s in pending.values())
                        fatal_errors.append(
                            ("timeout", f"Timed out after {timeout:.1f}s waiting on shards: {unfinished}")
                        )
                        _kill_pool_workers(executor)
                        break
                    done, _ = wait(pending.keys(), timeout=min(1.0, remaining), return_when=FIRST_COMPLETED)
                    if not done:
                        continue
                    for future in done:
                        shard = pending.pop(future)
                        completed_count += 1
                        try:
                            res = future.result()
                        except BrokenProcessPool as exc:
                            unfinished = [shard.label, *(s.label for s in pending.values())]
                            fatal_errors.append(
                                (
                                    shard.label,
                                    f"Worker process crashed ({exc}) while active shards included: {', '.join(unfinished)}",
                                )
                            )
                            pending.clear()
                            _kill_pool_workers(executor)
                            break
                        except BaseException:
                            fatal_errors.append((shard.label, traceback.format_exc()))
                            continue
                        results.append(res)
                        _print_shard_progress(out, completed_count, len(shards), shard, res)
            except BaseException:
                _kill_pool_workers(executor)
                raise
            finally:
                signal.signal(signal.SIGINT, previous_sigint)
                signal.signal(signal.SIGTERM, previous_sigterm)
                executor.shutdown(wait=not fatal_errors, cancel_futures=True)
                if fatal_errors:
                    _kill_pool_workers(executor)
    finally:
        shutil.rmtree(run_tmp, ignore_errors=True)

    shard_by_label = {s.label: s for s in shards}
    for res in results:
        expected_count = shard_by_label[res.label].test_count
        if res.ok and res.tests_run != expected_count:
            fatal_errors.append(
                (
                    res.label,
                    f"Shard {res.label} planned {expected_count} tests but reported {res.tests_run}",
                )
            )

    all_failures = [item for res in results for item in res.failures]
    all_errors = [*(item for res in results for item in res.errors), *fatal_errors]
    all_skipped = [item for res in results for item in res.skipped]
    all_unexpected = [item for res in results for item in res.unexpected_successes]
    expected_failures = sum(res.expected_failures for res in results)
    total_run = sum(res.tests_run for res in results)

    if not all_failures and not all_errors and not all_unexpected:
        if len(results) != len(shards) or total_run != len(discovered_ids):
            all_errors.append(
                (
                    "parity",
                    f"Planned {len(discovered_ids)} tests across {len(shards)} shards, "
                    f"but ran {total_run} tests across {len(results)} shards",
                )
            )
    if expected_skips is not None and len(all_skipped) != expected_skips:
        all_errors.append(
            (
                "skip-parity",
                f"Expected {expected_skips} skipped tests, but got {len(all_skipped)}: "
                f"{[sid for sid, _ in sorted(all_skipped)]}",
            )
        )

    for title, tb in all_failures:
        print("======================================================================", file=out)
        print(f"FAIL: {title}", file=out)
        print("----------------------------------------------------------------------", file=out)
        print(tb.rstrip(), file=out)
    for title, tb in all_errors:
        print("======================================================================", file=out)
        print(f"ERROR: {title}", file=out)
        print("----------------------------------------------------------------------", file=out)
        print(tb.rstrip(), file=out)
    for title in all_unexpected:
        print("======================================================================", file=out)
        print(f"UNEXPECTED SUCCESS: {title}", file=out)

    elapsed = time.monotonic() - started
    noun = "test" if total_run == 1 else "tests"
    print("----------------------------------------------------------------------", file=out)
    print(f"Ran {total_run} {noun} in {elapsed:.3f}s\n", file=out)

    ok = not all_failures and not all_errors and not all_unexpected
    infos: list[str] = []
    if not ok:
        if all_failures:
            infos.append(f"failures={len(all_failures)}")
        if all_errors:
            infos.append(f"errors={len(all_errors)}")
        if all_unexpected:
            infos.append(f"unexpected successes={len(all_unexpected)}")
    if all_skipped:
        infos.append(f"skipped={len(all_skipped)}")
    if expected_failures:
        infos.append(f"expected failures={expected_failures}")

    verdict = "OK" if ok else "FAILED"
    if infos:
        print(f"{verdict} ({', '.join(infos)})", file=out, flush=True)
    else:
        print(verdict, file=out, flush=True)

    summary: dict[str, object] = {
        "ok": ok,
        "discovered": len(discovered_ids),
        "shards": len(shards),
        "jobs": effective_jobs,
        "tests_run": total_run,
        "seconds": elapsed,
        "failures": len(all_failures),
        "errors": len(all_errors),
        "unexpected_successes": len(all_unexpected),
        "expected_failures": expected_failures,
        "skipped": sorted([list(pair) for pair in all_skipped]),
        "worker_pids": sorted({res.pid for res in results}),
        "worker_tmpdirs": sorted({res.tmpdir for res in results}),
    }
    return (0 if ok else 1), summary


def _print_shard_progress(out, index: int, total: int, shard: Shard, res: ShardResult) -> None:
    status = "OK" if res.ok else "FAIL"
    extras = [f"{res.tests_run} {'test' if res.tests_run == 1 else 'tests'}", f"{res.seconds:.2f}s"]
    if res.skipped:
        extras.append(f"skipped={len(res.skipped)}")
    if res.failures:
        extras.append(f"failures={len(res.failures)}")
    if res.errors:
        extras.append(f"errors={len(res.errors)}")
    print(f"[{index}/{total}] {status} {shard.label} ({', '.join(extras)})", file=out, flush=True)
    if not res.ok and res.output.strip():
        print(res.output.rstrip(), file=out, flush=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run tools/test_*.py in parallel across TestCase shards.")
    parser.add_argument("-s", "--start-dir", default="tools", help="Directory to start discovery (default: tools)")
    parser.add_argument("-p", "--pattern", default="test_*.py", help="Pattern to match test files (default: test_*.py)")
    parser.add_argument("-t", "--top-level-dir", default=None, help="Top-level directory of project")
    parser.add_argument("-j", "--jobs", type=int, default=None, help="Worker processes (overrides AOE2_TEST_IMPORT_JOBS)")
    parser.add_argument(
        "--timeout",
        type=float,
        default=float(os.environ.get("AOE2_TEST_IMPORT_TIMEOUT", "600")),
        help="Timeout in seconds (default: 600)",
    )
    parser.add_argument(
        "--expected-skips",
        type=int,
        default=(
            int(os.environ["AOE2_TEST_IMPORT_EXPECTED_SKIPS"])
            if os.environ.get("AOE2_TEST_IMPORT_EXPECTED_SKIPS", "").strip()
            else None
        ),
        help="Fail closed if the number of skipped tests differs from this count",
    )
    parser.add_argument("--json-out", type=Path, default=None, help="Optional JSON summary output path")
    args = parser.parse_args(argv)

    try:
        code, summary = run_suite(
            start_dir=args.start_dir,
            pattern=args.pattern,
            top_level_dir=args.top_level_dir,
            jobs=args.jobs,
            timeout=args.timeout,
            expected_skips=args.expected_skips,
            stream=sys.stdout,
        )
    except ValueError as exc:
        parser.error(str(exc))
        return 2

    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(summary, indent=2, sort_keys=True) + "\n")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
