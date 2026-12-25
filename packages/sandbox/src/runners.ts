import type { TestCaseResult } from "@ais/shared";

export const RESULT_MARKER = "__AIS_RESULT__:";

export function buildPythonRunnerScript(marker: string = RESULT_MARKER): string {
  return `
import json
import os
import sys
import time
import unittest

class AisTestResult(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.cases = []
        self._starts = {}
        self._subtest_failures = {}
        self._recorded = set()

    def startTest(self, test):
        super().startTest(test)
        self._starts[test.id()] = time.perf_counter()

    def _duration_ms(self, test):
        start = self._starts.get(test.id(), time.perf_counter())
        return round((time.perf_counter() - start) * 1000, 2)

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self._subtest_failures.setdefault(test.id(), []).append(
                self._exc_info_to_string(err, subtest)
            )

    def stopTest(self, test):
        super().stopTest(test)
        tid = test.id()
        if tid in self._subtest_failures and tid not in self._recorded:
            self._recorded.add(tid)
            self.cases.append({
                "name": tid,
                "passed": False,
                "durationMs": self._duration_ms(test),
                "error": "\\n".join(self._subtest_failures[tid]),
            })

    def addSuccess(self, test):
        super().addSuccess(test)
        tid = test.id()
        self._recorded.add(tid)
        sub_errs = self._subtest_failures.get(tid)
        if sub_errs:
            self.cases.append({
                "name": tid,
                "passed": False,
                "durationMs": self._duration_ms(test),
                "error": "\\n".join(sub_errs),
            })
            return
        self.cases.append({
            "name": tid,
            "passed": True,
            "durationMs": self._duration_ms(test),
        })

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self._recorded.add(test.id())
        self.cases.append({
            "name": test.id(),
            "passed": False,
            "durationMs": self._duration_ms(test),
            "error": self._exc_info_to_string(err, test),
        })

    def addError(self, test, err):
        super().addError(test, err)
        self._recorded.add(test.id())
        self.cases.append({
            "name": test.id(),
            "passed": False,
            "durationMs": self._duration_ms(test),
            "error": self._exc_info_to_string(err, test),
        })

def _flatten_tests(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _flatten_tests(item)
        else:
            yield item

def main():
    sys.path.insert(0, os.getcwd())
    loader = unittest.TestLoader()
    target_dir = "tests" if os.path.isdir("tests") else "."
    discovered = loader.discover(start_dir=target_dir, pattern="test_*.py")
    test_filter = os.environ.get("AIS_TEST_FILTER", "").strip()
    if test_filter:
        all_tests = list(_flatten_tests(discovered))
        exact_full = [t for t in all_tests if t.id() == test_filter]
        if exact_full:
            matched = exact_full
        else:
            suffix = [t for t in all_tests if t.id().endswith("." + test_filter)]
            matched = suffix if len(suffix) == 1 else []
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
        print(f"[{status}] {c['name']} ({c['durationMs']}ms)")
        if not c["passed"] and c.get("error"):
            print(c["error"].strip())
    payload = {"passed": passed, "total": total, "cases": result.cases}
    print("${marker}" + json.dumps(payload))
    sys.exit(0 if total > 0 and passed == total else 1)

if __name__ == "__main__":
    main()
`.trimStart();
}

export const PYTHON_RUNNER_SCRIPT = buildPythonRunnerScript(RESULT_MARKER);

export function buildNodeRunnerScript(marker: string = RESULT_MARKER): string {
  return `
import { run } from "node:test";
import fs from "node:fs";
import path from "node:path";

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

const files = collectTestFiles(path.join(process.cwd(), "tests"));
const fileNameSet = new Set(files.flatMap((f) => [f, path.relative(process.cwd(), f), path.basename(f)]));
const rawFilter = (process.env.AIS_TEST_FILTER || "").trim();
const escapedFilter = rawFilter.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");

async function executeRun(pattern) {
  const localCases = [];
  const runOpts = pattern ? { files, testNamePatterns: [pattern] } : { files };
  const stream = run(runOpts);
  for await (const event of stream) {
    if (event.type === "test:pass") {
      if (
        event.data.nesting === 0 &&
        event.data.name &&
        !fileNameSet.has(event.data.name) &&
        event.data.name !== event.data.file
      ) {
        localCases.push({
          name: event.data.name,
          passed: true,
          durationMs: Math.round((event.data.details?.duration_ms ?? 0) * 100) / 100,
        });
        console.log(\`[PASS] \${event.data.name}\`);
      }
    } else if (event.type === "test:fail") {
      if (event.data.nesting === 0 && event.data.name) {
        const errMsg = event.data.details?.error?.cause?.message
          || event.data.details?.error?.message
          || String(event.data.details?.error ?? "Test failed");
        localCases.push({
          name: event.data.name,
          passed: false,
          durationMs: Math.round((event.data.details?.duration_ms ?? 0) * 100) / 100,
          error: errMsg,
        });
        console.log(\`[FAIL] \${event.data.name}: \${errMsg}\`);
      }
    }
  }
  return localCases;
}

const cases = await executeRun(escapedFilter ? new RegExp("^" + escapedFilter + "$") : null);

const passed = cases.filter((c) => c.passed).length;
const total = cases.length;
console.log("${marker}" + JSON.stringify({ passed, total, cases }));
process.exit(total > 0 && passed === total ? 0 : 1);
`.trimStart();
}

export const NODE_RUNNER_SCRIPT = buildNodeRunnerScript(RESULT_MARKER);

export function parseMarkerOutput(
  stdout: string,
  marker: string = RESULT_MARKER
): {
  passed: number;
  total: number;
  cases: TestCaseResult[];
  cleanedStdout: string;
} | null {
  const lines = stdout.split(/\r?\n/);
  let parsed: { passed: number; total: number; cases: TestCaseResult[] } | null = null;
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

export function parseGoTestJsonOutput(stdout: string): {
  passed: number;
  total: number;
  cases: TestCaseResult[];
  cleanedStdout: string;
} {
  const outputByTest = new Map<string, string[]>();
  const cases: TestCaseResult[] = [];
  const prettyLines: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line) as {
        Action?: string;
        Test?: string;
        Output?: string;
        Elapsed?: number;
      };
      if (evt.Test && evt.Action === "output" && evt.Output) {
        const arr = outputByTest.get(evt.Test) ?? [];
        arr.push(evt.Output.trimEnd());
        outputByTest.set(evt.Test, arr);
      } else if (evt.Test && (evt.Action === "pass" || evt.Action === "fail")) {
        const passed = evt.Action === "pass";
        const logs = outputByTest.get(evt.Test)?.join("\n");
        cases.push({
          name: evt.Test,
          passed,
          durationMs: typeof evt.Elapsed === "number" ? Math.round(evt.Elapsed * 1000) : undefined,
          error: passed ? undefined : logs || "Test failed",
        });
        prettyLines.push(`[${passed ? "PASS" : "FAIL"}] ${evt.Test}`);
        if (!passed && logs) prettyLines.push(logs);
      }
    } catch {
      // Ignore non-JSON lines
    }
  }

  const passed = cases.filter((c) => c.passed).length;
  return {
    passed,
    total: cases.length,
    cases,
    cleanedStdout: prettyLines.join("\n") || stdout.trim(),
  };
}
