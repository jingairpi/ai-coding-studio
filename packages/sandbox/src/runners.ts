import type { TestCaseResult } from "@ais/shared";

export const RESULT_MARKER = "__AIS_RESULT__:";

/**
 * Generates an isolated Python unittest runner.
 * - Launched with `python3 -I _ais_runner.py` so candidate files (e.g. `json.py` or `unittest.py`)
 *   cannot shadow stdlib imports before the runner initializes.
 * - Loads ONLY the explicitly manifest-listed `testFilePaths` (when non-empty), preventing
 *   candidate-created test files under `tests/` from padding or diluting official scores.
 */
export function buildPythonRunnerScript(
  marker: string = RESULT_MARKER,
  testFilePaths: ReadonlyArray<string> = []
): string {
  const serializedFiles = JSON.stringify(testFilePaths);
  return `
import importlib.util
import json
import os
import sys
import time
import unittest

EXPLICIT_TEST_FILES = ${serializedFiles}

def _wire_id(raw_id):
    if (
        raw_id.startswith("ais-u:")
        or raw_id.count(".") < 2
        or any(0xD800 <= ord(c) <= 0xDFFF for c in raw_id)
    ):
        return "ais-u:" + "".join(
            "~~" if c == "~" else (f"~{ord(c):04x}" if 0xD800 <= ord(c) <= 0xDFFF else c)
            for c in raw_id
        )
    return raw_id

class AisTestResult(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.cases = []
        self.fixture_errors = []
        self._starts = {}
        self._subtest_failures = {}
        self._current_test = None
        self._current_case = None

    def startTest(self, test):
        super().startTest(test)
        self._current_test = test
        self._current_case = None
        self._subtest_failures.pop(test.id(), None)
        self._starts[test.id()] = time.perf_counter()

    def _duration_ms(self, test):
        start = self._starts.get(test.id(), time.perf_counter())
        return round((time.perf_counter() - start) * 1000, 2)

    def _record_case(self, test, passed, error=None):
        if not isinstance(test, unittest.TestCase):
            self.fixture_errors.append({
                "name": str(test),
                "passed": False,
                "durationMs": 0,
                "error": error or "Test fixture failure",
            })
            return
        if self._current_test is test and self._current_case is not None:
            existing = self._current_case
            existing["passed"] = existing["passed"] and passed
            if error:
                prev_err = existing.get("error") or ""
                existing["error"] = (prev_err + "\\n" + error).strip() if prev_err else error
            return
        entry = {
            "name": _wire_id(test.id()),
            "passed": passed,
            "durationMs": self._duration_ms(test),
        }
        if error:
            entry["error"] = error
        self.cases.append(entry)
        if self._current_test is test:
            self._current_case = entry

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self._subtest_failures.setdefault(test.id(), []).append(
                self._exc_info_to_string(err, subtest)
            )

    def stopTest(self, test):
        super().stopTest(test)
        tid = test.id()
        if tid in self._subtest_failures:
            self._record_case(test, False, "\\n".join(self._subtest_failures[tid]))
        if self._current_test is test:
            self._current_test = None
            self._current_case = None

    def addSuccess(self, test):
        super().addSuccess(test)
        sub_errs = self._subtest_failures.get(test.id())
        if sub_errs:
            self._record_case(test, False, "\\n".join(sub_errs))
            return
        self._record_case(test, True)

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self._record_case(test, False, self._exc_info_to_string(err, test))

    def addError(self, test, err):
        super().addError(test, err)
        self._record_case(test, False, self._exc_info_to_string(err, test))

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self._record_case(test, False, "Unexpected success")

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        parent = getattr(test, "test_case", None)
        if parent is not None:
            self._subtest_failures.setdefault(parent.id(), []).append(
                f"Unexpected skipped subtest ({test.id()}): {reason}"
            )
            return
        self._record_case(test, False, f"Unexpected skipped test: {reason}")

def _flatten_tests(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _flatten_tests(item)
        else:
            yield item

def _load_explicit_suite(loader, paths):
    suite = unittest.TestSuite()
    load_errors = []
    cwd = os.getcwd()
    for idx, rel in enumerate(paths):
        full = os.path.join(cwd, rel)
        if not os.path.isfile(full):
            load_errors.append({
                "name": f"load:{rel}",
                "passed": False,
                "durationMs": 0,
                "error": f"Official test file not found: {rel}",
            })
            continue
        safe_slug = "".join(ch if ch.isalnum() else "_" for ch in rel)
        mod_name = f"_ais_test_{idx}_{safe_slug}"
        try:
            spec = importlib.util.spec_from_file_location(mod_name, full)
            if spec is None or spec.loader is None:
                raise RuntimeError(f"Could not create module spec for {rel}")
            mod = importlib.util.module_from_spec(spec)
            sys.modules[mod_name] = mod
            spec.loader.exec_module(mod)
            suite.addTests(loader.loadTestsFromModule(mod))
        except Exception:
            import traceback
            load_errors.append({
                "name": f"import:{rel}",
                "passed": False,
                "durationMs": 0,
                "error": traceback.format_exc(),
            })
    return suite, load_errors

def main():
    # Add workspace AFTER stdlib imports are already resolved under -I isolation
    cwd = os.getcwd()
    if cwd not in sys.path:
        sys.path.insert(0, cwd)
    loader = unittest.TestLoader()
    load_errors = []
    if EXPLICIT_TEST_FILES:
        discovered, load_errors = _load_explicit_suite(loader, EXPLICIT_TEST_FILES)
    else:
        target_dir = "tests" if os.path.isdir("tests") else "."
        discovered = loader.discover(start_dir=target_dir, pattern="test_*.py")
    raw_filter_json = os.environ.get("AIS_TEST_FILTER_JSON")
    if raw_filter_json is not None:
        try:
            raw_filter = json.loads(raw_filter_json)
        except Exception:
            raw_filter = ""
    else:
        raw_filter = os.environ.get("AIS_TEST_FILTER", "")
    test_filter = raw_filter if isinstance(raw_filter, str) and raw_filter.strip() else ""
    if test_filter:
        is_full_id = (
            test_filter.startswith("ais-u:")
            or test_filter.startswith("_ais_test_")
            or test_filter.count(".") >= 2
        )
        all_tests = list(_flatten_tests(discovered))
        if is_full_id:
            exact_full = [t for t in all_tests if _wire_id(t.id()) == test_filter]
            if len(exact_full) == 1:
                matched = exact_full
            elif len(exact_full) > 1:
                load_errors.append({
                    "name": "filter",
                    "passed": False,
                    "durationMs": 0,
                    "error": f"Ambiguous exact filter matched {len(exact_full)} tests.",
                })
                matched = []
            else:
                matched = []
        else:
            if "." not in test_filter:
                suffix = [
                    t for t in all_tests
                    if getattr(t, "_testMethodName", "") == test_filter
                ]
            else:
                suffix = [
                    t for t in all_tests
                    if f"{t.__class__.__qualname__}.{getattr(t, '_testMethodName', '')}" == test_filter
                ]
            if len(suffix) > 1:
                load_errors.append({
                    "name": "filter",
                    "passed": False,
                    "durationMs": 0,
                    "error": f"Ambiguous shorthand filter matched {len(suffix)} tests.",
                })
                matched = []
            elif len(suffix) == 1 and _wire_id(suffix[0].id()).startswith("ais-u:"):
                load_errors.append({
                    "name": "filter",
                    "passed": False,
                    "durationMs": 0,
                    "error": "Shorthand filter matched an encoded test identifier; use the exact full wire identifier.",
                })
                matched = []
            else:
                matched = suffix
        suite = unittest.TestSuite()
        for t in matched:
            suite.addTest(t)
    else:
        suite = discovered
    result = AisTestResult()
    suite.run(result)
    passed = sum(1 for c in result.cases if c["passed"])
    total = len(result.cases)
    for c in result.cases:
        status = "PASS" if c["passed"] else "FAIL"
        safe_name = c["name"].encode("utf-8", "backslashreplace").decode("utf-8")
        print(f"[{status}] {safe_name} ({c['durationMs']}ms)")
        if not c["passed"] and c.get("error"):
            err_text = c["error"].strip()
            print(err_text.encode("utf-8", "backslashreplace").decode("utf-8"))
            c["error"] = (err_text[:65536] + "\\n... [error truncated]") if len(err_text) > 65536 else err_text
    load_error_msgs = [
        (f"{e['name']}: {e['error']}"[:8192] + "... [error truncated]")
        if len(f"{e['name']}: {e['error']}") > 8192
        else f"{e['name']}: {e['error']}"
        for e in load_errors
    ]
    fixture_error_msgs = [
        (f"{e['name']}: {e['error']}"[:8192] + "... [error truncated]")
        if len(f"{e['name']}: {e['error']}") > 8192
        else f"{e['name']}: {e['error']}"
        for e in result.fixture_errors
    ]
    effective_load_errors = ([] if (test_filter and total > 0) else load_error_msgs) + fixture_error_msgs
    for msg in effective_load_errors:
        print("[LOAD_ERROR] " + msg.encode("utf-8", "backslashreplace").decode("utf-8"))
    payload = {"passed": passed, "total": total, "cases": result.cases, "loadErrors": effective_load_errors}
    marker_overhead = len("${marker}".encode("utf-8")) + 1
    def _fit_payload(p, limit=786432 - marker_overhead):
        s = json.dumps(p)
        if len(s.encode("utf-8")) <= limit:
            return s
        orig_errs = [item.get("error") for item in p["cases"]]
        for cap in (16384, 4096, 1024, 256, 64):
            for idx, item in enumerate(p["cases"]):
                err = orig_errs[idx]
                if err and len(err) > cap:
                    item["error"] = "..." + err[-cap:]
            p["loadErrors"] = [(m[:cap] + "...") if len(m) > cap else m for m in p["loadErrors"]]
            s = json.dumps(p)
            if len(s.encode("utf-8")) <= limit:
                return s
        # Still over budget due to many cases: restore bounded errors (<=4 KiB) on failures and trim passing cases first
        for idx, item in enumerate(p["cases"]):
            err = orig_errs[idx]
            if err:
                item["error"] = ("..." + err[-4096:]) if len(err) > 4096 else err
        p["loadErrors"] = p["loadErrors"][:16]
        ordered = [item for item in p["cases"] if not item["passed"]] + [item for item in p["cases"] if item["passed"]]
        lo, hi = 0, len(ordered)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            p["cases"] = ordered[:mid]
            p["truncatedCases"] = len(ordered) - mid
            if len(json.dumps(p).encode("utf-8")) <= limit:
                lo = mid
            else:
                hi = mid - 1
        p["cases"] = ordered[:lo]
        if lo < len(ordered):
            p["truncatedCases"] = len(ordered) - lo
        else:
            p.pop("truncatedCases", None)
        s = json.dumps(p)
        if len(s.encode("utf-8")) <= limit:
            return s
        p["cases"] = []
        p["truncatedCases"] = len(ordered)
        p["loadErrors"] = [m[:128] for m in p["loadErrors"][:4]]
        return json.dumps(p)
    print("${marker}" + _fit_payload(payload), flush=True)
    sys.exit(0 if total > 0 and passed == total and result.wasSuccessful() and not effective_load_errors else 1)

if __name__ == "__main__":
    main()
`.trimStart();
}

/**
 * Generates an isolated Node `node:test` runner that executes ONLY the explicitly
 * manifest-listed `testFilePaths` (preventing candidate-created test files from padding scores).
 */
export function buildNodeRunnerScript(
  marker: string = RESULT_MARKER,
  testFilePaths: ReadonlyArray<string> = []
): string {
  const serializedFiles = JSON.stringify(testFilePaths);
  return `
import { run } from "node:test";
import fs from "node:fs";
import path from "node:path";

const EXPLICIT_TEST_FILES = ${serializedFiles};

function collectTestFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTestFiles(full));
    } else if (/\\.(test|spec)\\.(ts|mts|js|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

const missingExplicitFiles = [];
const files = EXPLICIT_TEST_FILES.length > 0
  ? EXPLICIT_TEST_FILES.map((p) => path.join(process.cwd(), p)).filter((p) => {
      if (!fs.existsSync(p)) {
        missingExplicitFiles.push(p);
        return false;
      }
      return true;
    })
  : collectTestFiles(path.join(process.cwd(), "tests"));
const toRelPosix = (f) => path.relative(process.cwd(), f).split(path.sep).join("/");
const rawEnv = (() => {
  if (process.env.AIS_TEST_FILTER_JSON) {
    try { const v = JSON.parse(process.env.AIS_TEST_FILTER_JSON); return typeof v === "string" ? v : ""; } catch { return ""; }
  }
  return process.env.AIS_TEST_FILTER || "";
})();
const rawFilter = rawEnv.trim().length > 0 ? rawEnv : "";
const sepIdx = rawFilter.indexOf("::");
const hasFileFilter = sepIdx > 0;
const filterFileRel = hasFileFilter ? rawFilter.slice(0, sepIdx).trim().replace(/\\\\/g, "/") : null;
const filterTestName = hasFileFilter ? rawFilter.slice(sepIdx + 2) : rawFilter;
const invalidEmptyQualified = hasFileFilter && filterTestName.trim().length === 0;
const targetFiles = invalidEmptyQualified
  ? []
  : hasFileFilter
    ? files.filter((f) => toRelPosix(f) === filterFileRel)
    : files;
const missingTargetFiles = invalidEmptyQualified
  ? []
  : hasFileFilter
    ? missingExplicitFiles.filter((f) => toRelPosix(f) === filterFileRel)
    : missingExplicitFiles;
const escapeRe = (s) => s.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&").replace(/[\\uD800-\\uDFFF]/g, (c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const EXIT_TOKEN = ${JSON.stringify(`${marker}FORCED_EXIT:`)};
const EXIT_PRELOAD = "data:text/javascript," + encodeURIComponent(
  'import fs from "node:fs"; const _aisOrigExit = process.exit.bind(process); process.exit = function(code) { try { fs.writeSync(2, "\\\\n" + ' +
    JSON.stringify(EXIT_TOKEN) +
    ' + String(code ?? 0) + "\\\\n"); } catch {} return _aisOrigExit(code); };'
);

async function executeRun(exactTopTestName) {
  globalThis.__aisForwardedStdoutBytes = globalThis.__aisForwardedStdoutBytes || 0;
  const localCases = [];
  const loadErrorItems = [];
  const reportedFiles = new Set();
  const pendingByFile = new Map();

  for (const mf of missingTargetFiles) {
    const label = toRelPosix(mf);
    const msg = \`file:\${label}: Official test file not found\`;
    loadErrorItems.push({ file: mf, message: msg });
    console.log(\`[LOAD_ERROR] \${msg}\`);
  }

  if (targetFiles.length === 0) {
    return { localCases, loadErrorItems };
  }

  const testNamePatterns = exactTopTestName
    ? [new RegExp("^" + escapeRe(exactTopTestName) + "$")]
    : undefined;
  const childExecArgv = [...process.execArgv, "--import", EXIT_PRELOAD];

  const realCwd = (() => { try { return fs.realpathSync(process.cwd()); } catch { return process.cwd(); } })();
  const redactWs = (s) => {
    let out = String(s);
    for (const r of [realCwd, process.cwd()]) if (r) out = out.split(r).join("<workspace>");
    return out;
  };
  const isSkippedOrTodo = (d) =>
    (d.skip !== undefined && d.skip !== false) ||
    (d.todo !== undefined && d.todo !== false);
  let totalMatchedTopCases = 0;
  const matchedFilterFiles = new Set();
  for (const entryFile of targetFiles) {
    const relEntryFile = toRelPosix(entryFile);
    const realEntryFile = (() => { try { return fs.realpathSync(entryFile); } catch { return entryFile; } })();
    let fileWrapperEnqueued = false;
    let userTestEnqueued = false;
    let matchedTopCasesInFile = 0;
    const unrelatedSuitesExecuted = new Set();
    const suiteDepthStats = new Map();
    const bumpParentDepth = (d, excluded) => {
      let st = suiteDepthStats.get(d - 1);
      if (!st) { st = { total: 0, active: 0 }; suiteDepthStats.set(d - 1, st); }
      st.total += 1;
      if (!excluded) st.active += 1;
    };
    const isSyntheticFail = (data, errMsg) => {
      if (!userTestEnqueued) return true;
      const err = data.details?.error;
      if (err?.failureType === "hookFailed" && !data.details?.type && (!data.file || data.name === data.file)) return true;
      const isEntry = data.name === entryFile || data.name === realEntryFile;
      if (!isEntry || data.details?.type === "suite") return false;
      if (data.entryFile) return false;
      return (data.line == null || (data.line === 1 && data.column === 1)) &&
        (errMsg === "test failed" || err?.cause === "test failed");
    };

    const stream = run({
      files: [entryFile],
      ...(testNamePatterns ? { testNamePatterns } : {}),
      execArgv: childExecArgv,
    });

    const MAX_FORWARDED_STDOUT = 16384;
    for await (const event of stream) {
      const d = event.data;
      if (event.type === "test:stdout" && typeof d?.message === "string" && d.message.length > 0) {
        const sanitized = d.message.split("${marker}").join("[MARKER]");
        const remaining = MAX_FORWARDED_STDOUT - globalThis.__aisForwardedStdoutBytes;
        const buf = Buffer.from(sanitized, "utf8");
        if (remaining > 0 && buf.length <= remaining) {
          globalThis.__aisForwardedStdoutBytes += buf.length;
          process.stdout.write(buf);
        } else {
          if (remaining > 0) {
            let cut = remaining;
            while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut -= 1;
            if (cut > 0) process.stdout.write(buf.subarray(0, cut));
            globalThis.__aisForwardedStdoutBytes = MAX_FORWARDED_STDOUT;
          }
          if (!globalThis.__aisStdoutTruncatedNoticed) {
            globalThis.__aisStdoutTruncatedNoticed = true;
            process.stdout.write("\\n...[stdout truncated at 16 KiB]\\n");
          }
        }
      } else if (event.type === "test:stderr" && typeof d?.message === "string") {
        for (const line of d.message.split(/\\r?\\n/)) {
          const idx = line.indexOf(EXIT_TOKEN);
          if (idx !== -1) {
            const code = line.slice(idx + EXIT_TOKEN.length).trim();
            const msg = \`file:\${relEntryFile}: process.exit(\${code}) called prematurely during test execution\`;
            if (!loadErrorItems.some((item) => item.file === entryFile && item.message === msg)) {
              loadErrorItems.push({ file: entryFile, message: msg });
              console.log(\`[LOAD_ERROR] \${msg}\`);
            }
          }
        }
      } else if (event.type === "test:start") {
        if (d.nesting === 0 && userTestEnqueued) {
          suiteDepthStats.clear();
        }
      } else if (event.type === "test:enqueue") {
        if (d.nesting === 0 && d.name) {
          if (!fileWrapperEnqueued) {
            fileWrapperEnqueued = true;
          } else {
            userTestEnqueued = true;
            pendingByFile.set(entryFile, (pendingByFile.get(entryFile) || 0) + 1);
          }
        }
      } else if (event.type === "test:complete") {
        if (d.nesting === 0 && d.name && userTestEnqueued) {
          const cur = pendingByFile.get(entryFile) || 0;
          if (cur > 0) pendingByFile.set(entryFile, cur - 1);
        }
      } else if (event.type === "test:pass" || event.type === "test:fail") {
        const isPass = event.type === "test:pass";
        if (d.nesting > 0) {
          const childStats = suiteDepthStats.get(d.nesting);
          suiteDepthStats.delete(d.nesting);
          const childEmptyOrExcluded = Boolean(
            d.details?.type === "suite" && (!childStats || childStats.active === 0)
          );
          bumpParentDepth(d.nesting, isSkippedOrTodo(d) || childEmptyOrExcluded);
        } else if (d.nesting === 0 && d.name) {
          if (isPass) {
            if (!userTestEnqueued) continue;
            const topStats = suiteDepthStats.get(0);
            suiteDepthStats.clear();
            reportedFiles.add(entryFile);
            if (exactTopTestName) {
              if (d.name !== exactTopTestName) {
                unrelatedSuitesExecuted.add(d.name);
                continue;
              }
              matchedTopCasesInFile += 1;
              totalMatchedTopCases += 1;
              matchedFilterFiles.add(entryFile);
            }
            const allExcludedSuite = Boolean(
              d.details?.type === "suite" && (!topStats || topStats.active === 0)
            );
            if (isSkippedOrTodo(d) || allExcludedSuite) continue;
            const qName = \`\${relEntryFile}::\${d.name}\`;
            localCases.push({
              name: qName,
              passed: true,
              durationMs: Math.round((d.details?.duration_ms ?? 0) * 100) / 100,
            });
            console.log(\`[PASS] \${qName}\`);
          } else {
            const rawErr = d.details?.error;
            const errMsg = rawErr?.cause?.message || rawErr?.message || String(rawErr ?? "Test failed");
            if (isSyntheticFail(d, errMsg)) {
              const rawLoad = \`file:\${relEntryFile}: \${redactWs(errMsg)}\`;
              const loadMsg = rawLoad.length > 8192 ? rawLoad.slice(0, 8192) + "..." : rawLoad;
              loadErrorItems.push({ file: entryFile, message: loadMsg });
              console.log(\`[LOAD_ERROR] \${loadMsg}\`);
              continue;
            }
            suiteDepthStats.clear();
            reportedFiles.add(entryFile);
            if (exactTopTestName) {
              if (d.name !== exactTopTestName) {
                unrelatedSuitesExecuted.add(d.name);
                continue;
              }
              matchedTopCasesInFile += 1;
              totalMatchedTopCases += 1;
              matchedFilterFiles.add(entryFile);
            }
            if (isSkippedOrTodo(d)) continue;
            const qName = \`\${relEntryFile}::\${d.name}\`;
            const bErr = errMsg.length > 65536 ? errMsg.slice(0, 65536) + "..." : errMsg;
            localCases.push({ name: qName, passed: false, durationMs: Math.round((d.details?.duration_ms ?? 0) * 100) / 100, error: bErr });
            console.log(\`[FAIL] \${qName}: \${bErr}\`);
          }
        }
      }
    }
    if (exactTopTestName && unrelatedSuitesExecuted.size > 0) {
      const msg = \`file:\${relEntryFile}: Ambiguous exact filter "\${exactTopTestName}" also executed unrelated suite(s): \${[...unrelatedSuitesExecuted].join(", ")}\`;
      loadErrorItems.push({ file: entryFile, message: msg });
      console.log(\`[LOAD_ERROR] \${msg}\`);
    }
    if (exactTopTestName && matchedTopCasesInFile > 1) {
      const msg = \`file:\${relEntryFile}: Ambiguous exact filter "\${exactTopTestName}" matched \${matchedTopCasesInFile} top-level tests\`;
      loadErrorItems.push({ file: entryFile, message: msg });
      console.log(\`[LOAD_ERROR] \${msg}\`);
    }
  }
  if (exactTopTestName && totalMatchedTopCases > 1 && matchedFilterFiles.size > 1) {
    const msg = \`Ambiguous exact filter "\${exactTopTestName}" matched \${totalMatchedTopCases} top-level tests across \${matchedFilterFiles.size} file(s); use a file-qualified filter (<file>::<testName>)\`;
    loadErrorItems.push({ file: "", message: msg });
    console.log(\`[LOAD_ERROR] \${msg}\`);
  }
  for (const [fk, remaining] of pendingByFile.entries()) {
    if (remaining > 0) {
      const msg = \`file:\${fk ? toRelPosix(fk) : "test-file"}: process exited prematurely with \${remaining} unfinished test(s)\`;
      loadErrorItems.push({ file: fk, message: msg });
      console.log(\`[LOAD_ERROR] \${msg}\`);
    }
  }
  if (!exactTopTestName) {
    for (const f of files) {
      if (!reportedFiles.has(f) && !loadErrorItems.some((item) => item.file === f)) {
        const msg = \`file:\${toRelPosix(f)}: exited without reporting any completed test cases\`;
        loadErrorItems.push({ file: f, message: msg });
        console.log(\`[LOAD_ERROR] \${msg}\`);
      }
    }
  }
  return { localCases, loadErrorItems };
}

const { localCases: cases, loadErrorItems } = await executeRun(
  rawFilter && !invalidEmptyQualified ? filterTestName : null
);
const passed = cases.filter((c) => c.passed).length;
const total = cases.length;
const effectiveLoadErrors = loadErrorItems.map((item) => item.message);
const fitPayload = (p) => {
  const limit = 786432 - Buffer.byteLength("${marker}", "utf8") - 1;
  const fit = (obj) => { const s = JSON.stringify(obj); return Buffer.byteLength(s, "utf8") <= limit ? s : null; };
  let s = fit(p); if (s) return s;
  const origErrs = p.cases.map((c) => c.error);
  for (const cap of [16384, 4096, 1024, 256, 64]) {
    p.cases.forEach((c, i) => { const e = origErrs[i]; if (e && e.length > cap) c.error = e.slice(0, cap) + "..."; });
    p.loadErrors = p.loadErrors.map((m) => (m.length > cap ? m.slice(0, cap) + "..." : m));
    s = fit(p); if (s) return s;
  }
  p.cases.forEach((c, i) => { const e = origErrs[i]; if (e) c.error = e.length > 4096 ? e.slice(0, 4096) + "..." : e; });
  p.loadErrors = p.loadErrors.slice(0, 16);
  const ordered = [...p.cases.filter((c) => !c.passed), ...p.cases.filter((c) => c.passed)];
  let lo = 0, hi = ordered.length;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; p.cases = ordered.slice(0, mid); p.truncatedCases = ordered.length - mid; if (fit(p)) lo = mid; else hi = mid - 1; }
  p.cases = ordered.slice(0, lo);
  if (lo < ordered.length) p.truncatedCases = ordered.length - lo; else delete p.truncatedCases;
  s = fit(p); if (s) return s;
  p.cases = []; p.truncatedCases = ordered.length; p.loadErrors = p.loadErrors.slice(0, 4).map((m) => m.slice(0, 128));
  return JSON.stringify(p);
};
process.stdout.write("\\n${marker}" + fitPayload({ passed, total, cases, loadErrors: effectiveLoadErrors }) + "\\n");
process.exitCode = total > 0 && passed === total && effectiveLoadErrors.length === 0 ? 0 : 1;
`.split("\n").map((l) => l.trim()).filter(Boolean).join("\n") + "\n";
}

export function encodeFilterJson(filter: string): string {
  return JSON.stringify(filter).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

export function matchesStructuredTestFilter(
  language: "python" | "typescript",
  caseName: string,
  filter: string
): boolean {
  if (language === "python") {
    if (caseName === filter) return true;
    const isFullId =
      filter.startsWith("ais-u:") ||
      filter.startsWith("_ais_test_") ||
      filter.split(".").length >= 3;
    if (isFullId) return false;
    if (caseName.startsWith("ais-u:")) return false;
    return caseName.endsWith(`.${filter}`);
  }
  const sepIdx = filter.indexOf("::");
  if (sepIdx > 0) {
    const fileRel = filter.slice(0, sepIdx).trim().replace(/\\/g, "/");
    const testName = filter.slice(sepIdx + 2);
    return caseName === `${fileRel}::${testName}`;
  }
  const caseSepIdx = caseName.indexOf("::");
  if (caseSepIdx <= 0) return false;
  return caseName.slice(caseSepIdx + 2) === filter;
}

export function parseMarkerOutput(
  stdout: string,
  marker: string = RESULT_MARKER
): {
  passed: number;
  total: number;
  cases: TestCaseResult[];
  loadErrors?: string[];
  truncatedCases?: number;
  cleanedStdout: string;
} | null {
  const lines = stdout.split(/\r?\n/);
  let parsed: {
    passed: number;
    total: number;
    cases: TestCaseResult[];
    loadErrors?: string[];
    truncatedCases?: number;
  } | null = null;
  const keptLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith(marker)) {
      try {
        const json = JSON.parse(line.slice(marker.length));
        if (typeof json.passed === "number" && typeof json.total === "number" && Array.isArray(json.cases)) {
          parsed = json;
          continue;
        }
      } catch {
        // Ignore malformed marker line
      }
    }
    keptLines.push(line);
  }

  if (!parsed) return null;
  return {
    ...parsed,
    cleanedStdout: keptLines.join("\n").trim(),
  };
}

/**
 * Parses `go test -json` output and normalizes to leaf test cases so parent tests
 * with subtests (`TestParent` + `TestParent/SubA`) are not double-counted.
 */
const GO_PKG_TARGET_RE = /^[A-Za-z0-9_.\-/+~]+$/;

export function buildGoExactTestRegex(filter: string): string {
  return filter
    .split("/")
    .map((seg) => `^${seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)
    .join("/");
}

/**
 * Computes the allowlist of Go package import paths present in the workspace's `go.mod`
 * that contain at least one official test file, mapping each import path to its safe
 * workspace-relative directory target (`"."` or `"./<subdir>"`).
 * Blocks candidates from targeting Go standard library or external packages (e.g. `errors::TestIs`).
 */
export function resolveAllowedGoPackages(
  workspaceFiles: ReadonlyArray<{ path: string; content: string }>,
  testFiles: ReadonlyArray<{ path: string; content: string }>
): Map<string, string> {
  const allowed = new Map<string, string>();
  const goMod = workspaceFiles.find((f) => f.path.trim().replace(/\\/g, "/") === "go.mod");
  if (!goMod) return allowed;
  let modulePath: string | null = null;
  for (const rawLine of goMod.content.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    const m = /^module\s+(?:"([^"]+)"|`([^`]+)`|(\S+))$/.exec(line);
    if (m) {
      modulePath = (m[1] || m[2] || m[3] || "").trim();
      break;
    }
  }
  if (!modulePath) return allowed;

  for (const tf of testFiles) {
    const clean = tf.path.trim().replace(/\\/g, "/");
    const lastSlash = clean.lastIndexOf("/");
    const dir = lastSlash === -1 ? "." : clean.slice(0, lastSlash);
    const importPath = dir === "." ? modulePath : `${modulePath}/${dir}`;
    const relTarget = dir === "." ? "." : `./${dir}`;
    allowed.set(importPath, relTarget);
  }
  return allowed;
}

/**
 * Parses a Go test filter which may be package-qualified (`example/a::TestOK` or
 * `example/a::TestParent/sub`) or bare (`TestOK`). Preserving package identity ensures
 * single-test execution targets ONLY the selected package when duplicate test names
 * exist across packages.
 */
export function parseGoTestFilter(filter: string): {
  pkgTarget: string;
  testName: string;
  regex: string;
  packageName: string | null;
} {
  const sepIdx = filter.indexOf("::");
  if (sepIdx > 0) {
    const pkg = filter.slice(0, sepIdx).trim();
    const testName = filter.slice(sepIdx + 2).trim();
    if (
      pkg &&
      testName &&
      !pkg.startsWith("-") &&
      !pkg.includes("..") &&
      GO_PKG_TARGET_RE.test(pkg)
    ) {
      return {
        pkgTarget: pkg,
        testName,
        regex: buildGoExactTestRegex(testName),
        packageName: pkg,
      };
    }
  }
  return {
    pkgTarget: "./...",
    testName: filter,
    regex: buildGoExactTestRegex(filter),
    packageName: null,
  };
}

export function matchesGoTestFilter(caseName: string, filter: string): boolean {
  const parsed = parseGoTestFilter(filter);
  if (parsed.packageName) {
    return caseName === `${parsed.packageName}::${parsed.testName}`;
  }
  return caseName === parsed.testName || caseName.endsWith(`::${parsed.testName}`);
}

/**
 * Matches when a candidate reruns a Go parent test (e.g. `example/a::TestParent`) whose
 * subtests now all pass, causing the parser to collapse the parent row into its subtests
 * (`example/a::TestParent/sub`).
 */
export function matchesGoTestParentFilter(caseName: string, filter: string): boolean {
  const parsed = parseGoTestFilter(filter);
  if (parsed.packageName) {
    return caseName.startsWith(`${parsed.packageName}::${parsed.testName}/`);
  }
  return (
    caseName.startsWith(`${parsed.testName}/`) ||
    caseName.includes(`::${parsed.testName}/`)
  );
}

export function parseGoTestJsonOutput(stdout: string): {
  passed: number;
  total: number;
  cases: TestCaseResult[];
  casePackages: Record<string, string[]>;
  loadErrors: string[];
  loadErrorItems: Array<{ pkg: string; message: string; isBuildFail: boolean }>;
  cleanedStdout: string;
} {
  const outputByTest = new Map<string, string[]>();
  const packageBuildOutput = new Map<string, string[]>();
  const failedTestsByPackage = new Map<string, number>();
  const casePackagesSet = new Map<string, Set<string>>();
  const startedTests = new Map<string, { pkg: string; test: string }>();
  const finishedTests = new Set<string>();
  const passedPackages = new Set<string>();
  const pkgCompletedNormally = new Set<string>();
  const pkgAbnormalExit = new Set<string>();
  // Track package-level and test-level panic evidence independently so an earlier benign
  // package diagnostic can never suppress a subsequent genuine test-level unrecovered panic.
  const pkgLevelPanicByPkg = new Map<string, string>();
  const testLevelPanicByPkg = new Map<string, { test: string; message: string }>();
  const structuredBuildFailedPackages = new Set<string>();
  const textualBuildFailedPackages = new Set<string>();
  const runtimeFailedPackages = new Set<string>();
  const rawCases: Array<TestCaseResult & { _pkg: string }> = [];
  const loadErrorItems: Array<{ pkg: string; message: string; isBuildFail: boolean }> = [];
  const prettyLines: string[] = [];

  const GO_PANIC_RE = /(?:^|\n)\s*(?:panic:|fatal error:)/;
  const GO_STACK_RE = /(?:^|\n)\s*goroutine\s+\d+\s+\[/;
  const GO_EXIT2_RE = /(?:^|\n)\s*exit status 2\s*(?:\n|$)/;
  const GO_TIMED_FAIL_RE = /^FAIL\t[^\s]+\t\d/;

  const pushLoadError = (pkg: string, message: string, isBuildFail = false) => {
    if (!loadErrorItems.some((e) => e.pkg === pkg && e.message === message)) {
      loadErrorItems.push({ pkg, message, isBuildFail });
      prettyLines.push(`[BUILD_ERROR] ${message}`);
    }
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line) as {
        Action?: string;
        Package?: string;
        ImportPath?: string;
        FailedBuild?: string;
        Test?: string;
        Output?: string;
        Elapsed?: number;
      };
      const pkgKey = evt.Package || evt.ImportPath || "";
      const testKey = `${pkgKey}::${evt.Test ?? ""}`;
      if (evt.Action === "build-output" && evt.Output) {
        const arr = packageBuildOutput.get(pkgKey) ?? [];
        arr.push(evt.Output.trimEnd());
        packageBuildOutput.set(pkgKey, arr);
      } else if (evt.Action === "build-fail") {
        if (evt.ImportPath) structuredBuildFailedPackages.add(evt.ImportPath);
        if (pkgKey) structuredBuildFailedPackages.add(pkgKey);
        const detail = packageBuildOutput.get(pkgKey)?.join("\n") || "build failed";
        pushLoadError(pkgKey, `build:${pkgKey || "package"}: ${detail}`, true);
      } else if (!evt.Test && evt.Action === "pass" && pkgKey) {
        passedPackages.add(pkgKey);
        pkgCompletedNormally.add(pkgKey);
      } else if (!evt.Test && evt.Action === "output" && evt.Output && pkgKey) {
        const arr = packageBuildOutput.get(pkgKey) ?? [];
        arr.push(evt.Output.trimEnd());
        packageBuildOutput.set(pkgKey, arr);
        const trimmedOut = evt.Output.trim();
        // Go's testing.M.Run() prints bare "FAIL\n" / "PASS\n" ONLY when the test binary finishes
        // running all scheduled tests normally (never emitted when an unrecovered panic crashes the binary).
        if (trimmedOut === "FAIL" || trimmedOut === "PASS") {
          pkgCompletedNormally.add(pkgKey);
        }
        if (
          trimmedOut === `FAIL\t${pkgKey} [build failed]` ||
          trimmedOut === `FAIL\t${pkgKey} [setup failed]`
        ) {
          textualBuildFailedPackages.add(pkgKey);
        }
        if (GO_TIMED_FAIL_RE.test(trimmedOut)) {
          runtimeFailedPackages.add(pkgKey);
        }
        if (GO_EXIT2_RE.test(evt.Output)) {
          pkgAbnormalExit.add(pkgKey);
          runtimeFailedPackages.add(pkgKey);
        }
        if (GO_PANIC_RE.test(evt.Output) && !pkgLevelPanicByPkg.has(pkgKey)) {
          pkgLevelPanicByPkg.set(pkgKey, `panic:${pkgKey}: ${trimmedOut}`);
        }
      } else if (!evt.Test && evt.Action === "fail" && pkgKey) {
        const pkgFailedTests = failedTestsByPackage.get(pkgKey) ?? 0;
        const pkgLogs = (packageBuildOutput.get(pkgKey) ?? []).join("\n");
        // Package failed without any individual test failing -> build/setup failure or uncaught
        // runtime crash/panic/fatal error in a goroutine or TestMain.
        if (pkgFailedTests === 0) {
          if (!loadErrorItems.some((e) => e.pkg === pkgKey)) {
            const correlatedBuildFail =
              structuredBuildFailedPackages.has(pkgKey) ||
              Boolean(evt.FailedBuild && structuredBuildFailedPackages.has(evt.FailedBuild));
            const isBuildFail =
              correlatedBuildFail ||
              (textualBuildFailedPackages.has(pkgKey) &&
                !runtimeFailedPackages.has(pkgKey) &&
                !pkgAbnormalExit.has(pkgKey) &&
                !GO_PANIC_RE.test(pkgLogs));
            pushLoadError(
              pkgKey,
              `pkg:${pkgKey}: ${pkgLogs || "package build, setup, or runtime crash"}`,
              isBuildFail
            );
          }
        }
      } else if (evt.Test && evt.Action === "run") {
        // A later test starting in the same package proves an earlier test-level panic candidate did not kill the binary
        const existingPanic = testLevelPanicByPkg.get(pkgKey);
        if (existingPanic && existingPanic.test !== evt.Test) {
          testLevelPanicByPkg.delete(pkgKey);
        }
        startedTests.set(testKey, { pkg: pkgKey, test: evt.Test });
        if (pkgKey) {
          for (const keyName of [evt.Test, `${pkgKey}::${evt.Test}`]) {
            let pkgs = casePackagesSet.get(keyName);
            if (!pkgs) {
              pkgs = new Set();
              casePackagesSet.set(keyName, pkgs);
            }
            pkgs.add(pkgKey);
          }
        }
      } else if (evt.Test && evt.Action === "output" && evt.Output) {
        const arr = outputByTest.get(testKey) ?? [];
        arr.push(evt.Output.trimEnd());
        outputByTest.set(testKey, arr);
      } else if (evt.Test && evt.Action === "skip") {
        finishedTests.add(testKey);
        if (pkgKey) {
          for (const keyName of [evt.Test, `${pkgKey}::${evt.Test}`]) {
            let pkgs = casePackagesSet.get(keyName);
            if (!pkgs) {
              pkgs = new Set();
              casePackagesSet.set(keyName, pkgs);
            }
            pkgs.add(pkgKey);
          }
        }
      } else if (evt.Test && (evt.Action === "pass" || evt.Action === "fail")) {
        const existingPanic = testLevelPanicByPkg.get(pkgKey);
        if (existingPanic && existingPanic.test !== evt.Test) {
          testLevelPanicByPkg.delete(pkgKey);
        }
        finishedTests.add(testKey);
        const passed = evt.Action === "pass";
        if (pkgKey) {
          for (const keyName of [evt.Test, `${pkgKey}::${evt.Test}`]) {
            let pkgs = casePackagesSet.get(keyName);
            if (!pkgs) {
              pkgs = new Set();
              casePackagesSet.set(keyName, pkgs);
            }
            pkgs.add(pkgKey);
          }
        }
        if (!passed && pkgKey) {
          failedTestsByPackage.set(pkgKey, (failedTestsByPackage.get(pkgKey) ?? 0) + 1);
        }
        const logs = outputByTest.get(testKey)?.join("\n");
        // Candidate unrecovered panic: failing test with both `panic:`/`fatal error:` and runtime stack trace.
        // Stored independently of package-level diagnostics and cleared if a later test runs or M.Run() finishes normally.
        if (!passed && logs && GO_PANIC_RE.test(logs) && GO_STACK_RE.test(logs)) {
          const panicLine =
            logs.split(/\r?\n/).find((l) => GO_PANIC_RE.test(l))?.trim() ?? logs.trim();
          testLevelPanicByPkg.set(pkgKey, {
            test: evt.Test,
            message: `panic:${pkgKey || "package"}: ${evt.Test} triggered unrecovered panic (${panicLine.slice(0, 160)})`,
          });
        }
        rawCases.push({
          _pkg: pkgKey,
          name: evt.Test,
          passed,
          durationMs: typeof evt.Elapsed === "number" ? Math.round(evt.Elapsed * 1000) : undefined,
          error: passed ? undefined : logs || "Test failed",
        });
        prettyLines.push(`[${passed ? "PASS" : "FAIL"}] ${pkgKey ? `${pkgKey}::` : ""}${evt.Test}`);
        if (!passed && logs) prettyLines.push(logs);
      }
    } catch {
      // Ignore non-JSON lines
    }
  }

  // Promote confirmed test-level unrecovered panics whenever the package did NOT finish M.Run() normally
  for (const [pkg, cand] of testLevelPanicByPkg.entries()) {
    if (!passedPackages.has(pkg) && !pkgCompletedNormally.has(pkg)) {
      pushLoadError(pkg, cand.message);
    }
  }
  // Promote package-level panic text only when no ordinary test failure explains the fail or exit status 2 occurred
  for (const [pkg, msg] of pkgLevelPanicByPkg.entries()) {
    if (passedPackages.has(pkg) || pkgCompletedNormally.has(pkg)) continue;
    if ((failedTestsByPackage.get(pkg) ?? 0) > 0 && !pkgAbnormalExit.has(pkg)) continue;
    pushLoadError(pkg, msg);
  }
  for (const pkg of pkgAbnormalExit) {
    if (!passedPackages.has(pkg) && !loadErrorItems.some((e) => e.pkg === pkg)) {
      const pkgLogs = (packageBuildOutput.get(pkg) ?? []).join("\n");
      pushLoadError(pkg, `panic:${pkg}: abnormal exit status 2 (${pkgLogs.slice(0, 160)})`);
    }
  }

  // Detect premature exit (e.g. os.Exit(0) / syscall.Exit(0) / crash) where a test started and never finished
  for (const [key, info] of startedTests.entries()) {
    if (!finishedTests.has(key)) {
      pushLoadError(
        info.pkg,
        `crash:${info.pkg || "package"}: test "${info.test}" started but did not complete (premature exit or crash)`
      );
    }
  }

  // Filter out parent tests that have child subtests within the SAME package ONLY when the
  // parent's outcome is explained by its children (keep an independently failed parent whose subtests all passed!).
  const cases: TestCaseResult[] = rawCases
    .filter((c) => {
      const children = rawCases.filter(
        (other) =>
          other._pkg === c._pkg &&
          other.name !== c.name &&
          other.name.startsWith(`${c.name}/`)
      );
      if (children.length === 0) return true;
      if (!c.passed && children.every((ch) => ch.passed)) {
        return true;
      }
      return false;
    })
    .map(({ _pkg, ...rest }) => ({
      ...rest,
      name: _pkg ? `${_pkg}::${rest.name}` : rest.name,
    }));

  const casePackages: Record<string, string[]> = Object.create(null);
  for (const [testName, pkgs] of casePackagesSet.entries()) {
    casePackages[testName] = Array.from(pkgs);
  }

  const passed = cases.filter((c) => c.passed).length;
  return {
    passed,
    total: cases.length,
    cases,
    casePackages,
    loadErrors: loadErrorItems.map((e) => e.message),
    loadErrorItems,
    cleanedStdout: prettyLines.join("\n") || stdout.trim(),
  };
}

/**
 * Byte-bounded stream capture using an O(1) fixed ring buffer for the rolling tail.
 * Preserves 100% of bytes up to `capBytes` (default 2 MiB); once exceeded, flags
 * `truncated = true` and retains an exact, chunk-size-independent `headCapBytes` head
 * plus `"\n"` line boundary plus exact `tailCapBytes` trailing bytes with O(1) per-push cost.
 * When `markerPrefix` is supplied (Python/Node runner nonce marker), also preserves the last
 * complete line matching `markerPrefix` (up to 800 KiB) in a low-overhead linear sideband so
 * post-marker shutdown noise (e.g. `atexit` or `process.on("exit")`) can never displace it.
 */
export function createBoundedOutputCapture(
  capBytes = 2 * 1024 * 1024,
  headCapBytes = 64 * 1024,
  tailCapBytes = 1024 * 1024,
  markerPrefix?: string
) {
  let fullChunks: Buffer[] | null = [];
  let headBuf: Buffer = Buffer.alloc(0);
  let tailRing: Buffer | null = null;
  let tailWritePos = 0;
  let tailFilled = 0;
  let totalBytes = 0;
  let truncated = false;

  // O(1) streaming line scanner for the runner's secret nonce marker (chunk-boundary safe)
  const markerBuf = markerPrefix ? Buffer.from(markerPrefix, "utf8") : null;
  const maxMarkerBytes = 800 * 1024;
  let lineState: "checking" | "capturing" | "skipping" = "checking";
  let matchedPrefixLen = 0;
  let capturingChunks: Buffer[] = [];
  let capturingLen = 0;
  let capturedMarkerLine: string | null = null;

  const finalizeCapturingLine = () => {
    if (lineState === "capturing" && capturingLen > 0) {
      let line = Buffer.concat(capturingChunks).toString("utf8");
      if (line.endsWith("\r")) line = line.slice(0, -1);
      capturedMarkerLine = line;
    }
    lineState = "checking";
    matchedPrefixLen = 0;
    capturingChunks = [];
    capturingLen = 0;
  };

  const scanForMarker = (chunk: Buffer) => {
    if (!markerBuf) return;
    let pos = 0;
    const len = chunk.length;
    while (pos < len) {
      if (lineState === "skipping") {
        const nl = chunk.indexOf(0x0a, pos);
        if (nl === -1) return;
        pos = nl + 1;
        lineState = "checking";
        matchedPrefixLen = 0;
      } else if (lineState === "checking") {
        const b = chunk[pos];
        if (b === 0x0a) {
          pos += 1;
          matchedPrefixLen = 0;
          continue;
        }
        if (b === markerBuf[matchedPrefixLen]) {
          matchedPrefixLen += 1;
          pos += 1;
          if (matchedPrefixLen === markerBuf.length) {
            lineState = "capturing";
            capturingChunks = [markerBuf];
            capturingLen = markerBuf.length;
          }
        } else {
          lineState = "skipping";
          matchedPrefixLen = 0;
          pos += 1;
        }
      } else {
        // lineState === "capturing"
        const nl = chunk.indexOf(0x0a, pos);
        const segEnd = nl === -1 ? len : nl;
        const segLen = segEnd - pos;
        if (segLen > 0) {
          if (capturingLen + segLen <= maxMarkerBytes) {
            capturingChunks.push(Buffer.from(chunk.subarray(pos, segEnd)));
            capturingLen += segLen;
          } else {
            // Exceeds max marker line budget; abort capturing this line and reset prefix state cleanly
            lineState = "skipping";
            matchedPrefixLen = 0;
            capturingChunks = [];
            capturingLen = 0;
            pos = nl === -1 ? len : nl + 1;
            if (nl !== -1) lineState = "checking";
            continue;
          }
        }
        if (nl !== -1) {
          finalizeCapturingLine();
          pos = nl + 1;
        } else {
          return;
        }
      }
    }
  };

  const writeTail = (buf: Buffer) => {
    if (!tailRing || tailCapBytes <= 0 || buf.length === 0) return;
    if (buf.length >= tailCapBytes) {
      buf.copy(tailRing, 0, buf.length - tailCapBytes, buf.length);
      tailWritePos = 0;
      tailFilled = tailCapBytes;
      return;
    }
    const firstPart = Math.min(buf.length, tailCapBytes - tailWritePos);
    buf.copy(tailRing, tailWritePos, 0, firstPart);
    const remaining = buf.length - firstPart;
    if (remaining > 0) {
      buf.copy(tailRing, 0, firstPart, buf.length);
    }
    tailWritePos = (tailWritePos + buf.length) % tailCapBytes;
    tailFilled = Math.min(tailCapBytes, tailFilled + buf.length);
  };

  return {
    push(chunk: Buffer) {
      if (chunk.length === 0) return;
      scanForMarker(chunk);
      totalBytes += chunk.length;
      if (fullChunks !== null) {
        if (totalBytes <= capBytes) {
          fullChunks.push(chunk);
          return;
        }
        truncated = true;
        const combined = Buffer.concat([...fullChunks, chunk]);
        fullChunks = null;
        headBuf = Buffer.from(combined.subarray(0, Math.min(headCapBytes, combined.length)));
        if (tailCapBytes > 0) {
          tailRing = Buffer.allocUnsafe(tailCapBytes);
          const tailStart = Math.max(headBuf.length, combined.length - tailCapBytes);
          writeTail(combined.subarray(tailStart));
        }
        return;
      }
      writeTail(chunk);
    },
    isTruncated(): boolean {
      return truncated;
    },
    toString(): string {
      if (lineState === "capturing" && capturingLen > 0) {
        finalizeCapturingLine();
      }
      if (fullChunks !== null) {
        return Buffer.concat(fullChunks).toString("utf8");
      }
      let out: string;
      if (!tailRing || tailFilled === 0) {
        out = headBuf.toString("utf8");
      } else {
        const tailBuf =
          tailFilled < tailCapBytes
            ? tailRing.subarray(0, tailFilled)
            : tailWritePos === 0
              ? tailRing
              : Buffer.concat([
                  tailRing.subarray(tailWritePos, tailCapBytes),
                  tailRing.subarray(0, tailWritePos),
                ]);
        out = Buffer.concat([headBuf, Buffer.from("\n"), tailBuf]).toString("utf8");
      }
      if (capturedMarkerLine) {
        return `${out}\n${capturedMarkerLine}\n`;
      }
      return out;
    },
  };
}
