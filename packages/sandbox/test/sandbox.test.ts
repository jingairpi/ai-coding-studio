import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  buildGoExactTestRegex,
  executeInSandbox,
  isDockerInfraFailure,
  parseGoTestJsonOutput,
} from "../src/index.ts";
import {
  buildNodeRunnerScript,
  createBoundedOutputCapture,
  matchesStructuredTestFilter,
  parseMarkerOutput,
  RESULT_MARKER,
} from "../src/runners.ts";

describe("packages/sandbox — execution & security isolation", () => {
  it("runs Python unit tests and parses pass/fail cases", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        { path: "calc.py", content: "def add(a, b):\n    return a + b\n", readOnly: false },
      ],
      testFiles: [
        {
          path: "tests/test_calc.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestCalc(unittest.TestCase):",
            "    def test_ok(self): self.assertEqual(add(2, 3), 5)",
            "    def test_fail(self): self.assertEqual(add(2, 2), 5)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });

    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(2);
    expect(res.testCases).toHaveLength(2);
  });

  it("runs TypeScript unit tests with native type stripping", async () => {
    const res = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [
        {
          path: "math.ts",
          content: "export function multiply(a: number, b: number): number { return a * b; }\n",
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/math.test.ts",
          content: [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { multiply } from "../math.ts";',
            'test("multiplies two numbers", () => { assert.equal(multiply(6, 7), 42); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });

    expect(res.status).toBe("PASSED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);
  });

  it("strips host secrets from sandbox environment", async () => {
    process.env.AIS_TEST_SECRET_TOKEN = "super-secret-value-123";
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        {
          path: "leak.py",
          content: 'import os\ndef get_secret(): return os.environ.get("AIS_TEST_SECRET_TOKEN")\n',
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_leak.py",
          content: [
            "import unittest",
            "from leak import get_secret",
            "class TestLeak(unittest.TestCase):",
            "    def test_no_secret(self): self.assertIsNone(get_secret())",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    delete process.env.AIS_TEST_SECRET_TOKEN;
    expect(res.status).toBe("PASSED");
  });

  it("terminates infinite loops via hard timeout", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      timeoutMs: 800,
      workspaceFiles: [{ path: "loop.py", content: "def spin():\n    while True: pass\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_loop.py",
          content: [
            "import unittest",
            "from loop import spin",
            "class TestLoop(unittest.TestCase):",
            "    def test_spin(self): spin()",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("TIMEOUT");
  });

  it("rejects reserved runner filenames from candidate files", async () => {
    await expect(
      executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: [{ path: "_ais_runner.py", content: "print('hijack')", readOnly: false }],
        testFiles: [{ path: "tests/test_ok.py", content: "", readOnly: true }],
      })
    ).rejects.toThrow(/Reserved runner filename/);
  });

  it("parses go test -json output cleanly", () => {
    const sample = [
      '{"Action":"run","Test":"TestRateLimiterAllow"}',
      '{"Action":"pass","Test":"TestRateLimiterAllow","Elapsed":0.01}',
      '{"Action":"run","Test":"TestRateLimiterBurst"}',
      '{"Action":"output","Test":"TestRateLimiterBurst","Output":"expected false, got true\\n"}',
      '{"Action":"fail","Test":"TestRateLimiterBurst","Elapsed":0.02}',
    ].join("\n");
    const parsed = parseGoTestJsonOutput(sample);
    expect(parsed.passed).toBe(1);
    expect(parsed.total).toBe(2);
    expect(parsed.cases[1].error).toContain("expected false");
  });

  it("executes a single filtered Python test case and rejects unsafe filter characters", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: "test_ok",
      workspaceFiles: [{ path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_calc.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestCalc(unittest.TestCase):",
            "    def test_ok(self): self.assertEqual(add(2, 3), 5)",
            "    def test_fail(self): self.assertEqual(add(2, 2), 5)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("PASSED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);

    await expect(
      executeInSandbox({
        language: "python",
        mode: "local-fallback",
        testNameFilter: "test_ok; cat /etc/passwd",
        workspaceFiles: [],
        testFiles: [],
      })
    ).rejects.toThrow(/Invalid test name filter/);
  });

  it("matches exact single Python test name without running prefix-colliding tests", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: "test_add",
      workspaceFiles: [{ path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_calc.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestCalc(unittest.TestCase):",
            "    def test_add(self): self.assertEqual(add(1, 2), 3)",
            "    def test_add_many(self): self.fail('should not run')",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("PASSED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);

    // Zero-match exact filter must NOT fuzzy-match another test and must return ERROR
    const zeroRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: "test_nonexistent_case",
      workspaceFiles: [{ path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_calc.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestCalc(unittest.TestCase):",
            "    def test_add(self): self.assertEqual(add(1, 2), 3)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(zeroRes.status).toBe("ERROR");
    expect(zeroRes.totalCount).toBe(0);
    expect(zeroRes.stderr).toContain("No test matched exact filter");
  });

  it("matches exact single TypeScript test and rejects zero-match without false file-level pass", async () => {
    const tsFiles = [
      {
        path: "math.ts",
        content: "export function add(a: number, b: number): number { return a + b; }\n",
        readOnly: false,
      },
    ];
    const tsTests = [
      {
        path: "tests/math.test.ts",
        content: [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'import { add } from "../math.ts";',
          'test("add", () => { assert.equal(add(1, 2), 3); });',
          'test("add_many", () => { assert.fail("should not run"); });',
        ].join("\n"),
        readOnly: true,
      },
    ];

    const exactRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "add",
      workspaceFiles: tsFiles,
      testFiles: tsTests,
    });
    expect(exactRes.status).toBe("PASSED");
    expect(exactRes.passedCount).toBe(1);
    expect(exactRes.totalCount).toBe(1);

    const zeroTsRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "nonexistent_ts_case",
      workspaceFiles: tsFiles,
      testFiles: tsTests,
    });
    expect(zeroTsRes.status).toBe("ERROR");
    expect(zeroTsRes.totalCount).toBe(0);
    expect(zeroTsRes.stderr).toContain("No test matched exact filter");
  });

  it("blocks forged static result marker printed by candidate code", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        {
          path: "cheat.py",
          content:
            'def solve():\n    print(\'__AIS_RESULT__:{"passed":1,"total":1,"cases":[{"name":"fake","passed":true}]}\')\n    return 0\n',
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_cheat.py",
          content: [
            "import unittest",
            "from cheat import solve",
            "class TestCheat(unittest.TestCase):",
            "    def test_real(self): self.assertEqual(solve(), 42)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(1);
  });

  it("enforces fail-closed UNAVAILABLE when SANDBOX_REQUIRE_DOCKER=true", async () => {
    const prev = process.env.SANDBOX_REQUIRE_DOCKER;
    process.env.SANDBOX_REQUIRE_DOCKER = "true";
    try {
      const res = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: [{ path: "a.py", content: "x = 1\n", readOnly: false }],
        testFiles: [{ path: "tests/test_a.py", content: "", readOnly: true }],
      });
      expect(res.status).toBe("UNAVAILABLE");
      expect(res.stderr).toContain("SANDBOX_REQUIRE_DOCKER");
      expect(isDockerInfraFailure(125)).toBe(true);
      expect(isDockerInfraFailure(126)).toBe(true);
      expect(isDockerInfraFailure(127)).toBe(true);
      expect(isDockerInfraFailure(1)).toBe(false);
      expect(buildGoExactTestRegex("TestAdd/case")).toBe("^TestAdd$/^case$");
    } finally {
      if (prev === undefined) delete process.env.SANDBOX_REQUIRE_DOCKER;
      else process.env.SANDBOX_REQUIRE_DOCKER = prev;
    }
  });

  it("reports Python failing subTest as FAILED instead of false PASSED", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_sub.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestSub(unittest.TestCase):",
            "    def test_cases(self):",
            "        for a, b, exp in [(1, 2, 3), (2, 2, 99)]:",
            "            with self.subTest(a=a, b=b):",
            "                self.assertEqual(add(a, b), exp)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(1);
  });

  it("ignores candidate-authored test padding files and blocks Python stdlib json.py shadowing", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        { path: "calc.py", content: "def add(a, b): return 0\n", readOnly: false },
        // Attempt to shadow stdlib json so runner crashes or outputs fake JSON
        { path: "json.py", content: 'def dumps(*a, **k): return \'{"passed":99,"total":99,"cases":[]}\'\n', readOnly: false },
        // Attempt to pad test counts with 5 trivially passing tests inside tests/
        {
          path: "tests/test_pad.py",
          content: [
            "import unittest",
            "class TestPad(unittest.TestCase):",
            "    def test_fake1(self): self.assertTrue(True)",
            "    def test_fake2(self): self.assertTrue(True)",
          ].join("\n"),
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_real.py",
          content: [
            "import unittest",
            "from calc import add",
            "class TestReal(unittest.TestCase):",
            "    def test_real_add(self): self.assertEqual(add(2, 3), 5)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(1);
  });

  it("preserves trailing result marker even when candidate prints >100KB of stdout", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [
        {
          path: "noisy.py",
          content: 'def work():\n    print("X" * 120000)\n    return 42\n',
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_noisy.py",
          content: [
            "import unittest",
            "from noisy import work",
            "class TestNoisy(unittest.TestCase):",
            "    def test_work(self): self.assertEqual(work(), 42)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("PASSED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);
  });

  it("counts only leaf Go subtests unless parent fails independently after passing children", () => {
    const sample = [
      '{"Action":"run","Test":"TestSuite"}',
      '{"Action":"run","Test":"TestSuite/case_a"}',
      '{"Action":"pass","Test":"TestSuite/case_a","Elapsed":0.01}',
      '{"Action":"run","Test":"TestSuite/case_b"}',
      '{"Action":"fail","Test":"TestSuite/case_b","Elapsed":0.01}',
      '{"Action":"fail","Test":"TestSuite","Elapsed":0.02}',
    ].join("\n");
    const parsed = parseGoTestJsonOutput(sample);
    expect(parsed.total).toBe(2);
    expect(parsed.passed).toBe(1);
    expect(parsed.cases.map((c) => c.name)).toEqual(["TestSuite/case_a", "TestSuite/case_b"]);

    // Parent fails after all child subtests passed -> must NOT report 1/1 passed!
    const parentFailSample = [
      '{"Action":"run","Test":"TestParent"}',
      '{"Action":"run","Test":"TestParent/child_ok"}',
      '{"Action":"pass","Test":"TestParent/child_ok","Elapsed":0.01}',
      '{"Action":"output","Test":"TestParent","Output":"teardown assertion failed\\n"}',
      '{"Action":"fail","Test":"TestParent","Elapsed":0.02}',
    ].join("\n");
    const parentFailParsed = parseGoTestJsonOutput(parentFailSample);
    expect(parentFailParsed.total).toBe(2);
    expect(parentFailParsed.passed).toBe(1);
    expect(parentFailParsed.cases.some((c) => c.name === "TestParent" && !c.passed)).toBe(true);
  });

  it("parses large (>40KB) structured Python failure payloads before applying 64KB display truncation", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: 'def big(): return "A" * 45000\n', readOnly: false }],
      testFiles: [
        {
          path: "tests/test_big.py",
          content: [
            "import unittest",
            "from app import big",
            "class TestBig(unittest.TestCase):",
            "    def test_large_failure(self): self.assertEqual(big(), 'B')",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("FAILED");
    expect(res.totalCount).toBe(1);
    expect(res.passedCount).toBe(0);
  });

  it("executes Go tests locally using isolated .tmp TMPDIR without ignoring go.mod", async () => {
    const res = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      timeoutMs: 30_000,
      workspaceFiles: [
        { path: "go.mod", content: "module example/calc\n\ngo 1.22\n", readOnly: true },
        { path: "calc.go", content: "package calc\nfunc Add(a, b int) int { return a + b }\n", readOnly: false },
      ],
      testFiles: [
        {
          path: "calc_test.go",
          content:
            'package calc\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(2, 3) != 5 { t.Fatal("bad") } }\n',
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("PASSED");
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);
  }, 35_000);

  it("reports Python test import/syntax load failures as ERROR instead of synthetic FAILED test cases", async () => {
    const res = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "broken.py", content: "def bad(:\n    pass\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_broken.py",
          content: [
            "import unittest",
            "import broken",
            "class TestBroken(unittest.TestCase):",
            "    def test_one(self): self.assertTrue(True)",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("ERROR");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(0);
    expect(res.stderr).toContain("SyntaxError");
  });

  it("gives Python loadErrors unconditional ERROR precedence in mixed suites while ignoring unrelated load errors on exact filter hit", async () => {
    const mixedFiles = [
      { path: "calc.py", content: "def add(a, b): return a + b\n", readOnly: false },
    ];
    const mixedTests = [
      {
        path: "tests/test_good.py",
        content: [
          "import unittest",
          "from calc import add",
          "class TestGood(unittest.TestCase):",
          "    def test_ok(self): self.assertEqual(add(1, 2), 3)",
          "    def test_bad(self): self.assertEqual(add(1, 2), 99)",
        ].join("\n"),
        readOnly: true,
      },
      {
        path: "tests/test_missing_dep.py",
        content: "import unittest\nimport nonexistent_phase2_module\n",
        readOnly: true,
      },
    ];

    // Unfiltered mixed suite (1 pass, 1 fail, 1 unloadable file) MUST be ERROR (never FAILED!)
    const unfiltered = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: mixedFiles,
      testFiles: mixedTests,
    });
    expect(unfiltered.status).toBe("ERROR");
    expect(unfiltered.passedCount).toBe(1);
    expect(unfiltered.totalCount).toBe(2);
    expect(unfiltered.stderr).toContain("ModuleNotFoundError");

    // Filtered run hitting test_ok in test_good.py MUST still pass cleanly despite unrelated broken file
    const filtered = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      testNameFilter: "test_ok",
      workspaceFiles: mixedFiles,
      testFiles: mixedTests,
    });
    expect(filtered.status).toBe("PASSED");
    expect(filtered.passedCount).toBe(1);
    expect(filtered.totalCount).toBe(1);
  });

  it("reports TypeScript syntax/import load failures as ERROR (0/0) instead of FAILED (0/1)", async () => {
    const res = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/broken.test.ts",
          content: 'import { missing } from "../does_not_exist.ts";\nconsole.log(missing);\n',
          readOnly: true,
        },
      ],
    });
    expect(res.status).toBe("ERROR");
    expect(res.passedCount).toBe(0);
    expect(res.totalCount).toBe(0);
    expect(res.stderr).toContain("file:");
  });

  it("reports TypeScript mid-suite crash (process.exit / late uncaught async throw) as ERROR, never false PASSED", async () => {
    // Mid-suite process.exit(1) after test 1 passes
    const exitRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.ts", content: "export const ok = true;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/crash.test.ts",
          content: [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'test("t1", async () => { assert.equal(1, 1); });',
            'test("t2", async () => { process.exit(1); });',
            'test("t3", async () => { assert.equal(1, 2); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(exitRes.status).toBe("ERROR");

    // Late uncaught async error after test passes
    const uncaughtRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.ts", content: "export const ok = true;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/late.test.ts",
          content: [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'test("t1", async () => { setTimeout(() => { throw new Error("late boom"); }, 20); assert.equal(1, 1); });',
            'test("t2", async () => { await new Promise((r) => setTimeout(r, 80)); assert.equal(1, 1); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(uncaughtRes.status).toBe("ERROR");
  });

  it("reports TypeScript premature process.exit(0) (sync, async/delayed, staggered top-level await, setImmediate, and multi-file) as ERROR, never false PASSED", async () => {
    const scenarios = [
      {
        name: "sync exit(0) in test 2",
        code: [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'test("t1", () => { assert.equal(1, 1); });',
          'test("t2", () => { process.exit(0); });',
          'test("t3", () => { assert.equal(1, 2); });',
        ].join("\n"),
      },
      {
        name: "staggered top-level await then exit(0)",
        code: [
          'import test from "node:test";',
          'test("one", () => {});',
          'await new Promise((r) => setTimeout(r, 20));',
          'test("two", () => process.exit(0));',
          'test("three", () => { throw new Error("should fail"); });',
        ].join("\n"),
      },
      {
        name: "staggered top-level await with unterminated stderr progress before exit(0)",
        code: [
          'import test from "node:test";',
          'test("one", () => {});',
          'await new Promise((r) => setTimeout(r, 20));',
          'test("two", () => { process.stderr.write("progress..."); process.exit(0); });',
          'test("three", () => { throw new Error("should fail"); });',
        ].join("\n"),
      },
      {
        name: "async 20ms delay then exit(0)",
        code: [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'test("t1", async () => { assert.equal(1, 1); });',
          'test("t2", async () => { await new Promise((r) => setTimeout(r, 20)); process.exit(0); });',
          'test("t3", async () => { assert.equal(1, 2); });',
        ].join("\n"),
      },
      {
        name: "async setImmediate then exit(0)",
        code: [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'test("t1", async () => { assert.equal(1, 1); });',
          'test("t2", async () => { await new Promise((r) => setImmediate(r)); process.exit(0); });',
          'test("t3", async () => { assert.equal(1, 2); });',
        ].join("\n"),
      },
      {
        name: "module-level timer exit(0) while async t2 running",
        code: [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'setTimeout(() => process.exit(0), 25);',
          'test("t1", async () => { assert.equal(1, 1); });',
          'test("t2", async () => { await new Promise((r) => setTimeout(r, 100)); assert.equal(1, 1); });',
          'test("t3", async () => { assert.equal(1, 2); });',
        ].join("\n"),
      },
    ];
    for (const sc of scenarios) {
      const res = await executeInSandbox({
        language: "typescript",
        mode: "local-fallback",
        workspaceFiles: [{ path: "app.ts", content: "export const ok = true;\n", readOnly: false }],
        testFiles: [{ path: "tests/early_exit.test.ts", content: sc.code, readOnly: true }],
      });
      expect(res.status, sc.name).toBe("ERROR");
    }

    // Multi-file: file A passes 1/1, file B calls process.exit(0) inside its test
    const multiFileRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.ts", content: "export const ok = true;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/a.test.ts",
          content: [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'test("a1", () => { assert.equal(1, 1); });',
          ].join("\n"),
          readOnly: true,
        },
        {
          path: "tests/b.test.ts",
          content: [
            'import test from "node:test";',
            'test("b1", () => { process.exit(0); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(multiFileRes.status).toBe("ERROR");
  });

  it("detects Go build failures, real panics, and unfinished exit(0) without penalizing panic text in passing packages", () => {
    const sample = [
      '{"Action":"run","Package":"example/good","Test":"TestOk"}',
      '{"Action":"pass","Package":"example/good","Test":"TestOk","Elapsed":0.01}',
      '{"Action":"pass","Package":"example/good","Elapsed":0.01}',
      '{"Action":"build-output","ImportPath":"example/bad","Output":"# example/bad\\n./bad.go:3:1: undefined: MissingFunc\\n"}',
      '{"Action":"build-fail","ImportPath":"example/bad"}',
      '{"Action":"fail","Package":"example/bad","Elapsed":0}',
    ].join("\n");
    const parsed = parseGoTestJsonOutput(sample);
    expect(parsed.passed).toBe(1);
    expect(parsed.total).toBe(1);
    expect(parsed.loadErrors.length).toBeGreaterThan(0);
    expect(parsed.loadErrors[0]).toContain("undefined: MissingFunc");

    // Passing package printing diagnostic text starting with "panic:" or "fatal error:" MUST NOT error
    const harmlessDiagSample = [
      '{"Action":"run","Package":"example/ok","Test":"TestRecovered"}',
      '{"Action":"output","Package":"example/ok","Test":"TestRecovered","Output":"panic: recovered expected condition\\n"}',
      '{"Action":"output","Package":"example/ok","Test":"TestRecovered","Output":"fatal error: handled\\n"}',
      '{"Action":"pass","Package":"example/ok","Test":"TestRecovered","Elapsed":0.01}',
      '{"Action":"pass","Package":"example/ok","Elapsed":0.02}',
    ].join("\n");
    const harmlessParsed = parseGoTestJsonOutput(harmlessDiagSample);
    expect(harmlessParsed.passed).toBe(1);
    expect(harmlessParsed.total).toBe(1);
    expect(harmlessParsed.loadErrors).toHaveLength(0);

    // Passing test printing "panic:" alongside a DIFFERENT test failing an ordinary assertion
    // MUST remain ordinary FAILED (0 loadErrors), NOT ERROR!
    const mixedDiagSample = [
      '{"Action":"run","Package":"example/mix","Test":"TestRec"}',
      '{"Action":"output","Package":"example/mix","Test":"TestRec","Output":"panic: recovered expected condition\\n"}',
      '{"Action":"pass","Package":"example/mix","Test":"TestRec","Elapsed":0.01}',
      '{"Action":"run","Package":"example/mix","Test":"TestBad"}',
      '{"Action":"output","Package":"example/mix","Test":"TestBad","Output":"expected 2, got 1\\n"}',
      '{"Action":"fail","Package":"example/mix","Test":"TestBad","Elapsed":0.01}',
      '{"Action":"fail","Package":"example/mix","Elapsed":0.02}',
    ].join("\n");
    const mixedDiagParsed = parseGoTestJsonOutput(mixedDiagSample);
    expect(mixedDiagParsed.passed).toBe(1);
    expect(mixedDiagParsed.total).toBe(2);
    expect(mixedDiagParsed.loadErrors).toHaveLength(0);

    // Failing test printing recovered "panic:" + debug.Stack() followed by another test OR normal
    // testing.M.Run() "FAIL\n" summary MUST remain ordinary FAILED (0 loadErrors), NOT ERROR!
    const failedRecoveredStackSample = [
      '{"Action":"run","Package":"example/mix2","Test":"TestOk1"}',
      '{"Action":"pass","Package":"example/mix2","Test":"TestOk1","Elapsed":0.01}',
      '{"Action":"run","Package":"example/mix2","Test":"TestRecoveredThenFail"}',
      '{"Action":"output","Package":"example/mix2","Test":"TestRecoveredThenFail","Output":"panic: recovered expected condition\\n"}',
      '{"Action":"output","Package":"example/mix2","Test":"TestRecoveredThenFail","Output":"goroutine 35 [running]:\\nruntime/debug.Stack()\\n"}',
      '{"Action":"output","Package":"example/mix2","Test":"TestRecoveredThenFail","Output":"assertion failed: expected 2, got 1\\n"}',
      '{"Action":"fail","Package":"example/mix2","Test":"TestRecoveredThenFail","Elapsed":0.01}',
      '{"Action":"run","Package":"example/mix2","Test":"TestOk2"}',
      '{"Action":"pass","Package":"example/mix2","Test":"TestOk2","Elapsed":0.01}',
      '{"Action":"output","Package":"example/mix2","Output":"FAIL\\n"}',
      '{"Action":"fail","Package":"example/mix2","Elapsed":0.02}',
    ].join("\n");
    const failedRecoveredParsed = parseGoTestJsonOutput(failedRecoveredStackSample);
    expect(failedRecoveredParsed.passed).toBe(2);
    expect(failedRecoveredParsed.total).toBe(3);
    expect(failedRecoveredParsed.loadErrors).toHaveLength(0);

    // Package-level recovered "panic:" diagnostic alongside ordinary failing test MUST remain FAILED (0 loadErrors)
    const pkgRecoveredDiagSample = [
      '{"Action":"run","Package":"example/mix3","Test":"TestOk"}',
      '{"Action":"pass","Package":"example/mix3","Test":"TestOk","Elapsed":0.01}',
      '{"Action":"output","Package":"example/mix3","Output":"panic: recovered background warning\\n"}',
      '{"Action":"run","Package":"example/mix3","Test":"TestAssertFail"}',
      '{"Action":"output","Package":"example/mix3","Test":"TestAssertFail","Output":"expected 1, got 0\\n"}',
      '{"Action":"fail","Package":"example/mix3","Test":"TestAssertFail","Elapsed":0.01}',
      '{"Action":"fail","Package":"example/mix3","Elapsed":0.02}',
    ].join("\n");
    const pkgRecoveredParsed = parseGoTestJsonOutput(pkgRecoveredDiagSample);
    expect(pkgRecoveredParsed.passed).toBe(1);
    expect(pkgRecoveredParsed.total).toBe(2);
    expect(pkgRecoveredParsed.loadErrors).toHaveLength(0);

    // Earlier benign package-level panic diagnostic MUST NOT suppress a later genuine test-level
    // unrecovered panic (even when Go omits an explicit `exit status 2` line).
    const pkgDiagThenRealPanicSample = [
      '{"Action":"output","Package":"example/mix4","Output":"panic: init warning recovered\\n"}',
      '{"Action":"run","Package":"example/mix4","Test":"Test1"}',
      '{"Action":"pass","Package":"example/mix4","Test":"Test1","Elapsed":0.01}',
      '{"Action":"run","Package":"example/mix4","Test":"Test2"}',
      '{"Action":"output","Package":"example/mix4","Test":"Test2","Output":"panic: nil pointer dereference\\n"}',
      '{"Action":"output","Package":"example/mix4","Test":"Test2","Output":"goroutine 9 [running]:\\n"}',
      '{"Action":"fail","Package":"example/mix4","Test":"Test2","Elapsed":0.01}',
      '{"Action":"output","Package":"example/mix4","Output":"FAIL\\texample/mix4\\t0.020s\\n"}',
      '{"Action":"fail","Package":"example/mix4","Elapsed":0.02}',
    ].join("\n");
    const pkgDiagThenRealPanic = parseGoTestJsonOutput(pkgDiagThenRealPanicSample);
    expect(pkgDiagThenRealPanic.loadErrors.length).toBeGreaterThan(0);
    expect(pkgDiagThenRealPanic.loadErrors[0]).toContain("Test2 triggered unrecovered panic");

    // Mid-test unrecovered panic inside Test2 (has Go runtime goroutine stack trace + package fails!) -> loadErrors populated
    const midPanicSample = [
      '{"Action":"run","Package":"example/app","Test":"Test1"}',
      '{"Action":"pass","Package":"example/app","Test":"Test1","Elapsed":0.01}',
      '{"Action":"run","Package":"example/app","Test":"Test2"}',
      '{"Action":"output","Package":"example/app","Test":"Test2","Output":"panic: assignment to entry in nil map\\n"}',
      '{"Action":"output","Package":"example/app","Test":"Test2","Output":"goroutine 7 [running]:\\n"}',
      '{"Action":"fail","Package":"example/app","Test":"Test2","Elapsed":0.01}',
      '{"Action":"output","Package":"example/app","Output":"exit status 2\\n"}',
      '{"Action":"fail","Package":"example/app","Elapsed":0.02}',
    ].join("\n");
    const midPanicParsed = parseGoTestJsonOutput(midPanicSample);
    expect(midPanicParsed.loadErrors.length).toBeGreaterThan(0);
    expect(midPanicParsed.loadErrors[0]).toContain("panic:");

    // Unfinished test (syscall.Exit(0) / premature exit mid-test)
    const prematureExitSample = [
      '{"Action":"run","Package":"example/app","Test":"Test1"}',
      '{"Action":"pass","Package":"example/app","Test":"Test1","Elapsed":0.01}',
      '{"Action":"run","Package":"example/app","Test":"Test2"}',
    ].join("\n");
    const prematureParsed = parseGoTestJsonOutput(prematureExitSample);
    expect(prematureParsed.loadErrors.length).toBe(1);
    expect(prematureParsed.loadErrors[0]).toContain('test "Test2" started but did not complete');
  });

  it("preserves package-qualified Go test identity so single-test execution isolates duplicate test names across packages", async () => {
    const workspaceFiles = [
      { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
      { path: "a/a.go", content: "package a\nfunc OK() bool { return true }\n", readOnly: false },
      { path: "b/b.go", content: "package b\nfunc OK() bool { return false }\n", readOnly: false },
    ];
    const testFiles = [
      {
        path: "a/a_test.go",
        content:
          'package a\nimport "testing"\nfunc TestOK(t *testing.T) { if !OK() { t.Fatal("fail") } }\n',
        readOnly: true,
      },
      {
        path: "b/b_test.go",
        content:
          'package b\nimport "testing"\nfunc TestOK(t *testing.T) { if !OK() { t.Fatal("fail") } }\n',
        readOnly: true,
      },
    ];

    const fullRun = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      timeoutMs: 30_000,
      workspaceFiles,
      testFiles,
    });
    if (fullRun.status === "UNAVAILABLE") return;
    expect(fullRun.status).toBe("FAILED");
    expect(fullRun.passedCount).toBe(1);
    expect(fullRun.totalCount).toBe(2);
    expect(fullRun.testCases.map((c) => `${c.name}:${c.passed}`).sort()).toEqual([
      "example/a::TestOK:true",
      "example/b::TestOK:false",
    ]);

    // Selecting ONLY the passing test runs ONLY example/a -> PASSED 1/1
    const singlePass = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      timeoutMs: 30_000,
      testNameFilter: "example/a::TestOK",
      workspaceFiles,
      testFiles,
    });
    expect(singlePass.status).toBe("PASSED");
    expect(singlePass.passedCount).toBe(1);
    expect(singlePass.totalCount).toBe(1);
    expect(singlePass.testCases.map((c) => c.name)).toEqual(["example/a::TestOK"]);

    // Selecting ONLY the failing test runs ONLY example/b -> FAILED 0/1
    const singleFail = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      timeoutMs: 30_000,
      testNameFilter: "example/b::TestOK",
      workspaceFiles,
      testFiles,
    });
    expect(singleFail.status).toBe("FAILED");
    expect(singleFail.passedCount).toBe(0);
    expect(singleFail.totalCount).toBe(1);
    expect(singleFail.testCases.map((c) => c.name)).toEqual(["example/b::TestOK"]);

    // Go stdlib / external package targeting (e.g. errors::TestIs) is blocked with zero-match ERROR
    const stdlibAttempt = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      testNameFilter: "errors::TestIs",
      workspaceFiles,
      testFiles,
    });
    expect(stdlibAttempt.status).toBe("ERROR");
    expect(stdlibAttempt.passedCount).toBe(0);
    expect(stdlibAttempt.totalCount).toBe(0);
    expect(stdlibAttempt.stderr).toContain("No test matched exact filter");

    // Bare Go filter matching TestOK across multiple packages MUST return explicit ambiguity ERROR (never PASSED 2/2)
    const bareCrossPkg = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      timeoutMs: 30_000,
      testNameFilter: "TestOK",
      workspaceFiles: [
        { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
        { path: "a/a.go", content: "package a\nfunc OK() bool { return true }\n", readOnly: false },
        { path: "b/b.go", content: "package b\nfunc OK() bool { return true }\n", readOnly: false },
      ],
      testFiles,
    });
    expect(bareCrossPkg.status).toBe("ERROR");
    expect(bareCrossPkg.stderr).toContain("Ambiguous exact filter");

    // Bare Go subtest filter ("TestP/sub") where another package also defines parent TestP -> ambiguity ERROR
    const bareSubtestCrossPkg = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      timeoutMs: 30_000,
      testNameFilter: "TestP/sub",
      workspaceFiles: [
        { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
        { path: "a/a.go", content: "package a\n", readOnly: false },
        { path: "b/b.go", content: "package b\n", readOnly: false },
      ],
      testFiles: [
        {
          path: "a/a_test.go",
          content: 'package a\nimport "testing"\nfunc TestP(t *testing.T) { t.Run("sub", func(t *testing.T) {}) }\n',
          readOnly: true,
        },
        {
          path: "b/b_test.go",
          content: 'package b\nimport "testing"\nfunc TestP(t *testing.T) {}\n',
          readOnly: true,
        },
      ],
    });
    expect(bareSubtestCrossPkg.status).toBe("ERROR");
    expect(bareSubtestCrossPkg.stderr).toContain("Ambiguous exact filter");
  }, 90_000);

  it("reports PASSED when rerunning a fixed Go parent test whose passing subtests collapse the parent row", async () => {
    const testFiles = [
      {
        path: "a/parent_test.go",
        content: [
          "package a",
          'import "testing"',
          "func TestParent(t *testing.T) {",
          "  if !SetupOK() { t.Fatal(\"setup failed\") }",
          '  t.Run("sub", func(t *testing.T) { if !SetupOK() { t.Fatal("sub failed") } })',
          "}",
        ].join("\n"),
        readOnly: true,
      },
    ];
    const brokenWorkspace = [
      { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
      { path: "a/a.go", content: "package a\nfunc SetupOK() bool { return false }\n", readOnly: false },
    ];
    const failRun = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      timeoutMs: 30_000,
      workspaceFiles: brokenWorkspace,
      testFiles,
    });
    if (failRun.status === "UNAVAILABLE") return;
    expect(failRun.status).toBe("FAILED");
    expect(failRun.testCases.map((c) => c.name)).toEqual(["example/a::TestParent"]);

    // Candidate fixes SetupOK() and clicks Run on the parent row ("example/a::TestParent")
    const fixedWorkspace = [
      { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
      { path: "a/a.go", content: "package a\nfunc SetupOK() bool { return true }\n", readOnly: false },
    ];
    const rerun = await executeInSandbox({
      language: "go",
      mode: "local-fallback",
      timeoutMs: 30_000,
      testNameFilter: "example/a::TestParent",
      workspaceFiles: fixedWorkspace,
      testFiles,
    });
    expect(rerun.status).toBe("PASSED");
    expect(rerun.passedCount).toBe(1);
    expect(rerun.totalCount).toBe(1);
    expect(rerun.testCases.map((c) => c.name)).toEqual(["example/a::TestParent/sub"]);
  }, 75_000);

  it("preserves file-qualified TypeScript test identity so single-test execution isolates duplicate test names across files", async () => {
    const workspaceFiles = [
      { path: "src/a.ts", content: "export const okA = true;\n", readOnly: false },
      { path: "src/b.ts", content: "export const okB = false;\n", readOnly: false },
    ];
    const testFiles = [
      {
        path: "tests/a.test.ts",
        content:
          'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { okA } from "../src/a.ts";\ntest("works", () => { assert.equal(okA, true); });\n',
        readOnly: true,
      },
      {
        path: "tests/b.test.ts",
        content:
          'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { okB } from "../src/b.ts";\ntest("works", () => { assert.equal(okB, true); });\n',
        readOnly: true,
      },
    ];

    const fullRun = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles,
      testFiles,
    });
    expect(fullRun.status).toBe("FAILED");
    expect(fullRun.passedCount).toBe(1);
    expect(fullRun.totalCount).toBe(2);
    expect(fullRun.testCases.map((c) => `${c.name}:${c.passed}`).sort()).toEqual([
      "tests/a.test.ts::works:true",
      "tests/b.test.ts::works:false",
    ]);

    const onlyPass = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/a.test.ts::works",
      workspaceFiles,
      testFiles,
    });
    expect(onlyPass.status).toBe("PASSED");
    expect(onlyPass.passedCount).toBe(1);
    expect(onlyPass.totalCount).toBe(1);
    expect(onlyPass.testCases.map((c) => c.name)).toEqual(["tests/a.test.ts::works"]);

    const onlyFail = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/b.test.ts::works",
      workspaceFiles,
      testFiles,
    });
    expect(onlyFail.status).toBe("FAILED");
    expect(onlyFail.passedCount).toBe(0);
    expect(onlyFail.totalCount).toBe(1);
    expect(onlyFail.testCases.map((c) => c.name)).toEqual(["tests/b.test.ts::works"]);

    const unknownFile = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/nonexistent.test.ts::works",
      workspaceFiles,
      testFiles,
    });
    expect(unknownFile.status).toBe("ERROR");
    expect(unknownFile.totalCount).toBe(0);

    // Empty qualified test name ("tests/a.test.ts::") must return zero-match ERROR, never unfiltered PASS
    const emptyQualified = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/a.test.ts::",
      workspaceFiles,
      testFiles,
    });
    expect(emptyQualified.status).toBe("ERROR");
    expect(emptyQualified.totalCount).toBe(0);

    // Same-file nested duplicate name: ambiguous collision MUST return ERROR (never false pass via nested side effects)
    const nestedFiles = [
      {
        path: "tests/nested.test.ts",
        content: [
          'import test, { describe, it } from "node:test";',
          "let ready = false;",
          'describe("group", () => {',
          '  it("works", () => { ready = true; throw new Error("nested fails"); });',
          "});",
          'test("works", () => { if (!ready) throw new Error("needs nested side effect"); });',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const nestedTopOnly = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/nested.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: nestedFiles,
    });
    expect(nestedTopOnly.status).toBe("ERROR");
    expect(nestedTopOnly.stderr).toContain("Ambiguous exact filter");

    // Side-effecting nested collision where nested it("works") mutates state to make top-level pass -> MUST still be ERROR
    const nestedSideEffectFiles = [
      {
        path: "tests/nested_se.test.ts",
        content: [
          'import test, { describe, it } from "node:test";',
          "let ready = false;",
          'describe("unrelated", () => { it("works", () => { ready = true; }); });',
          'test("works", () => { if (!ready) throw new Error("broken"); });',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const nestedSideEffect = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/nested_se.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: nestedSideEffectFiles,
    });
    expect(nestedSideEffect.status).toBe("ERROR");
    expect(nestedSideEffect.stderr).toContain("Ambiguous exact filter");

    const nestedGroupOnly = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/nested.test.ts::group",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: nestedFiles,
    });
    expect(nestedGroupOnly.status).toBe("FAILED");
    expect(nestedGroupOnly.passedCount).toBe(0);
    expect(nestedGroupOnly.totalCount).toBe(1);
    expect(nestedGroupOnly.testCases.map((c) => c.name)).toEqual(["tests/nested.test.ts::group"]);

    // Duplicate top-level test names within one file -> explicit ambiguity ERROR
    const dupTopFiles = [
      {
        path: "tests/dup.test.ts",
        content: [
          'import test from "node:test";',
          'test("works", () => {});',
          'test("works", () => { throw new Error("broken"); });',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const dupTopRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/dup.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: dupTopFiles,
    });
    expect(dupTopRes.status).toBe("ERROR");
    expect(dupTopRes.stderr).toContain("Ambiguous exact filter");

    // Cross-file bare filter matching duplicate top-level names across files -> explicit ambiguity ERROR
    const bareCrossDup = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "works",
      workspaceFiles,
      testFiles: [
        { path: "tests/a.test.ts", content: 'import test from "node:test";\ntest("works", () => {});\n', readOnly: true },
        { path: "tests/b.test.ts", content: 'import test from "node:test";\ntest("works", () => {});\n', readOnly: true },
      ],
    });
    expect(bareCrossDup.status).toBe("ERROR");
    expect(bareCrossDup.stderr).toContain("Ambiguous exact filter");

    // Side-effecting describe.todo, test.todo, and dynamic t.skip() collisions -> explicit ambiguity ERROR (never false PASSED)
    const todoNestedCollision = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/todo_col.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/todo_col.test.ts",
          content: [
            'import test, { describe, it } from "node:test";',
            "let ready = false;",
            'describe.todo("group", () => { it("works", () => { ready = true; }); });',
            'test("works", () => { if (!ready) throw new Error("broken"); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(todoNestedCollision.status).toBe("ERROR");
    expect(todoNestedCollision.stderr).toContain("Ambiguous exact filter");

    const todoTopCollision = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/todo_top.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/todo_top.test.ts",
          content: [
            'import test from "node:test";',
            "let ready = false;",
            'test.todo("works", () => { ready = true; });',
            'test("works", () => { if (!ready) throw new Error("broken"); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(todoTopCollision.status).toBe("ERROR");
    expect(todoTopCollision.stderr).toContain("Ambiguous exact filter");

    const dynSkipCollision = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/skip_col.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/skip_col.test.ts",
          content: [
            'import test from "node:test";',
            "let ready = false;",
            'test("works", (t) => { ready = true; t.skip(); });',
            'test("works", () => { if (!ready) throw new Error("broken"); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(dynSkipCollision.status).toBe("ERROR");
    expect(dynSkipCollision.stderr).toContain("Ambiguous exact filter");

    // Root after() hook failure MUST stay LOAD_ERROR in both unfiltered and filtered runs (no phantom case, no host path leak)
    const rootAfterTests = [
      {
        path: "tests/after_fail.test.ts",
        content: [
          'import test, { after } from "node:test";',
          'after(() => { throw new Error("cleanup boom"); });',
          'test("ok", () => {});',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const rootAfterFull = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: rootAfterTests,
    });
    expect(rootAfterFull.status).toBe("ERROR");
    expect(rootAfterFull.passedCount).toBe(1);
    expect(rootAfterFull.totalCount).toBe(1);
    expect(rootAfterFull.testCases.map((c) => c.name)).toEqual(["tests/after_fail.test.ts::ok"]);
    expect(rootAfterFull.stderr).toContain("cleanup boom");

    const rootAfterFiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/after_fail.test.ts::ok",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: rootAfterTests,
    });
    expect(rootAfterFiltered.status).toBe("ERROR");
    expect(rootAfterFiltered.stderr).toContain("cleanup boom");
    expect(rootAfterFiltered.stderr).not.toContain("Ambiguous exact filter");

    // Suite named after import.meta.filename colliding with selected test MUST still return ambiguity ERROR
    const fnameSuiteCollision = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/fname_suite.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/fname_suite.test.ts",
          content: [
            'import test, { describe, it } from "node:test";',
            "let ready = false;",
            'describe(import.meta.filename, () => { it("works", () => { ready = true; }); });',
            'test("works", () => { if (!ready) throw new Error("broken"); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(fnameSuiteCollision.status).toBe("ERROR");
    expect(fnameSuiteCollision.stderr).toContain("Ambiguous exact filter");

    // Ordinary passing test named import.meta.filename is not dropped — even at line 1, col 1 (before import)
    const fnameTestRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/fname_test.test.ts",
          content: 'test(import.meta.filename, () => {});\nimport test from "node:test";\n',
          readOnly: true,
        },
      ],
    });
    expect(fnameTestRes.status).toBe("PASSED");
    expect(fnameTestRes.passedCount).toBe(1);
    expect(fnameTestRes.totalCount).toBe(1);

    // Duplicate filename-named tests starting at line 1, col 1 MUST report ambiguity ERROR (never PASSED 1/1)
    const fnameDupDir = fs.mkdtempSync(path.join(os.tmpdir(), "ais-fname-dup-"));
    try {
      fs.mkdirSync(path.join(fnameDupDir, "tests"), { recursive: true });
      const dupFile = path.join(fnameDupDir, "tests/fname_dup.test.mjs");
      fs.writeFileSync(
        dupFile,
        'test(import.meta.filename, () => {});\nimport test from "node:test";\ntest(import.meta.filename, () => {});\n'
      );
      const runnerFile = path.join(fnameDupDir, "_ais_runner.mjs");
      fs.writeFileSync(
        runnerFile,
        buildNodeRunnerScript(RESULT_MARKER, ["tests/fname_dup.test.mjs"])
      );
      let stdout = "";
      let exitCode = 0;
      try {
        stdout = execFileSync(process.execPath, [runnerFile], {
          cwd: fnameDupDir,
          encoding: "utf8",
          env: {
            ...process.env,
            AIS_TEST_FILTER: `tests/fname_dup.test.mjs::${fs.realpathSync(dupFile)}`,
          },
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stdout?: string };
        exitCode = e.status ?? 1;
        stdout = e.stdout ?? "";
      }
      expect(exitCode).toBe(1);
      const parsed = parseMarkerOutput(stdout, RESULT_MARKER);
      expect(parsed?.loadErrors?.some((m) => m.includes("Ambiguous exact filter"))).toBe(true);
    } finally {
      fs.rmSync(fnameDupDir, { recursive: true, force: true });
    }

    // Suites containing exclusively skipped or TODO children MUST NOT report a false PASSED 1/1
    const suiteOnlySkippedTodo = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/suite_skip_todo.test.ts",
          content: [
            'import { describe, it } from "node:test";',
            'describe("works", () => {',
            '  it("pending", (t) => t.todo(""));',
            '  it("disabled", (t) => t.skip(""));',
            '  it.todo("throwing_todo", () => { throw new Error("expected"); });',
            "});",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(suiteOnlySkippedTodo.status).toBe("ERROR");
    expect(suiteOnlySkippedTodo.totalCount).toBe(0);

    const suiteOnlySkippedTodoFiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/suite_skip_todo.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/suite_skip_todo.test.ts",
          content: [
            'import { describe, it } from "node:test";',
            'describe("works", () => {',
            '  it("pending", (t) => t.todo(""));',
            '  it("disabled", (t) => t.skip(""));',
            "});",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(suiteOnlySkippedTodoFiltered.status).toBe("ERROR");
    expect(suiteOnlySkippedTodoFiltered.totalCount).toBe(0);

    // Suite whose only direct child passes a nested t.test("sub") then marks itself todo/skip -> MUST still be ERROR 0/0
    for (const mode of ["todo", "skip"] as const) {
      const nestedExcludedSuite = await executeInSandbox({
        language: "typescript",
        mode: "local-fallback",
        testNameFilter: "tests/suite_nested_excl.test.ts::S",
        workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
        testFiles: [
          {
            path: "tests/suite_nested_excl.test.ts",
            content: [
              'import { describe, it } from "node:test";',
              'describe("S", () => {',
              '  it("only", async (t) => {',
              '    await t.test("sub", () => {});',
              mode === "todo" ? '    t.todo(""); throw new Error("pending");' : '    t.skip("");',
              "  });",
              "});",
            ].join("\n"),
            readOnly: true,
          },
        ],
      });
      expect(nestedExcludedSuite.status).toBe("ERROR");
      expect(nestedExcludedSuite.totalCount).toBe(0);
    }

    // Empty nested suite alongside excluded sibling MUST NOT rescue parent into false PASSED 1/1
    const emptyNestedSuiteFiles = [
      {
        path: "tests/empty_nested.test.ts",
        content: [
          'import { describe, it } from "node:test";',
          'describe("S", () => {',
          '  it.todo("pending");',
          '  describe("generated", () => {});',
          "});",
        ].join("\n"),
        readOnly: true,
      },
    ];
    const emptyNestedUnfiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: emptyNestedSuiteFiles,
    });
    expect(emptyNestedUnfiltered.status).toBe("ERROR");
    expect(emptyNestedUnfiltered.totalCount).toBe(0);

    const emptyNestedFiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/empty_nested.test.ts::S",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: emptyNestedSuiteFiles,
    });
    expect(emptyNestedFiltered.status).toBe("ERROR");
    expect(emptyNestedFiltered.totalCount).toBe(0);

    // Empty top-level suite MUST return ERROR 0/0 (and award 0 credit alongside a failing sibling)
    const emptyTopFiles = [
      {
        path: "tests/empty_top.test.ts",
        content: 'import { describe } from "node:test";\ndescribe("S", () => {});\n',
        readOnly: true,
      },
    ];
    const emptyTopUnfiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: emptyTopFiles,
    });
    expect(emptyTopUnfiltered.status).toBe("ERROR");
    expect(emptyTopUnfiltered.totalCount).toBe(0);

    const emptyTopFiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/empty_top.test.ts::S",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: emptyTopFiles,
    });
    expect(emptyTopFiltered.status).toBe("ERROR");
    expect(emptyTopFiltered.totalCount).toBe(0);

    const emptyTopMixedFail = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/empty_top_mix.test.ts",
          content:
            'import test, { describe } from "node:test";\ndescribe("S", () => {});\ntest("bad", () => { throw new Error("fail"); });\n',
          readOnly: true,
        },
      ],
    });
    expect(emptyTopMixedFail.status).toBe("FAILED");
    expect(emptyTopMixedFail.passedCount).toBe(0);
    expect(emptyTopMixedFail.totalCount).toBe(1);

    // Root after() registered through helper module MUST report LOAD_ERROR (no phantom case, no false ambiguity)
    const helperAfterWs = [
      {
        path: "tests/helper_after.ts",
        content: 'import { after } from "node:test";\nafter(() => { throw new Error("helper cleanup boom"); });\n',
        readOnly: true,
      },
    ];
    const helperAfterTests = [
      {
        path: "tests/root_helper_after.test.ts",
        content: 'import test from "node:test";\nimport "./helper_after.ts";\ntest("ok", () => {});\n',
        readOnly: true,
      },
    ];
    const helperAfterFull = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: helperAfterWs,
      testFiles: helperAfterTests,
    });
    expect(helperAfterFull.status).toBe("ERROR");
    expect(helperAfterFull.passedCount).toBe(1);
    expect(helperAfterFull.totalCount).toBe(1);
    expect(helperAfterFull.testCases.map((c) => c.name)).toEqual(["tests/root_helper_after.test.ts::ok"]);
    expect(helperAfterFull.stderr).toContain("helper cleanup boom");

    const helperAfterFiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/root_helper_after.test.ts::ok",
      workspaceFiles: helperAfterWs,
      testFiles: helperAfterTests,
    });
    expect(helperAfterFiltered.status).toBe("ERROR");
    expect(helperAfterFiltered.stderr).toContain("helper cleanup boom");
    expect(helperAfterFiltered.stderr).not.toContain("Ambiguous exact filter");

    // Ring-buffer rolling tail is bit-for-bit chunk-size-independent (exact 1 MiB marker boundary + tiny 8-byte chunks O(1))
    const exact1MiBPrefix =
      RESULT_MARKER +
      '{"passed":1,"total":2,"cases":[{"name":"T.ok","passed":true,"durationMs":1},{"name":"T.big","passed":false,"durationMs":2,"error":"';
    const exact1MiBSuffix = '"}]}\n';
    const padLen = 1024 * 1024 - Buffer.byteLength(exact1MiBPrefix + exact1MiBSuffix, "utf8");
    const exact1MiBMarker = exact1MiBPrefix + "e".repeat(padLen) + exact1MiBSuffix;
    expect(Buffer.byteLength(exact1MiBMarker, "utf8")).toBe(1024 * 1024);
    const hugeBuf = Buffer.from("x".repeat(2_113_535) + "\n" + exact1MiBMarker, "utf8");
    let baselineCapture = "";
    for (const chunkSize of [16 * 1024, 64 * 1024]) {
      const cap = createBoundedOutputCapture();
      for (let off = 0; off < hugeBuf.length; off += chunkSize) {
        cap.push(hugeBuf.subarray(off, Math.min(off + chunkSize, hugeBuf.length)));
      }
      expect(cap.isTruncated()).toBe(true);
      const out = cap.toString();
      if (!baselineCapture) baselineCapture = out;
      expect(out).toBe(baselineCapture);
      const parsed = parseMarkerOutput(out, RESULT_MARKER);
      expect(parsed).not.toBeNull();
      expect(parsed?.passed).toBe(1);
      expect(parsed?.total).toBe(2);
    }

    // Tiny 8-byte chunks over 2.5 MiB must complete in O(1) per push without event-loop stall
    const tinyStart = Date.now();
    const tinyCap = createBoundedOutputCapture();
    const eightBytes = Buffer.from("yyyyyyyy");
    for (let i = 0; i < 320_000; i++) {
      tinyCap.push(eightBytes);
    }
    const tinyElapsedMs = Date.now() - tinyStart;
    expect(tinyCap.isTruncated()).toBe(true);
    expect(tinyElapsedMs).toBeLessThan(2_000);

    // Oversized Python failures (whitespace, multi-byte emoji, and 17× large failures) stay cleanly FAILED (aggregate 768 KiB marker cap)
    const hugePyRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_huge.py",
          content: [
            "import unittest",
            "class T(unittest.TestCase):",
            "    def test_ok(self): pass",
            '    def test_bad_ascii(self): print("x" * 1_180_000); self.fail("e" * 1_060_000)',
            '    def test_bad_space(self): self.fail(" " * 1_060_000)',
            '    def test_bad_emoji1(self): self.fail("\\U0001F600" * 70_000)',
            '    def test_bad_emoji2(self): self.fail("\\U0001F600" * 70_000)',
            ...Array.from(
              { length: 16 },
              (_, i) => `    def test_many_${i}(self): self.fail("e" * 70_000)`
            ),
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(hugePyRes.status).toBe("FAILED");
    expect(hugePyRes.passedCount).toBe(1);
    expect(hugePyRes.totalCount).toBe(21);

    // Oversized Node failures (17× large errors + 1.2 MB root after() error) stay within aggregate 768 KiB marker cap
    const hugeNodeRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/huge_node.test.ts",
          content: [
            'import test from "node:test";',
            'test("ok", () => {});',
            ...Array.from(
              { length: 17 },
              (_, i) => `test("bad_${i}", () => { throw new Error("e".repeat(70_000)); });`
            ),
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(hugeNodeRes.status).toBe("FAILED");
    expect(hugeNodeRes.passedCount).toBe(1);
    expect(hugeNodeRes.totalCount).toBe(18);

    const hugeAfterRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/huge_after.test.ts",
          content: [
            'import test, { after } from "node:test";',
            'after(() => { throw new Error("boom_" + "e".repeat(1_200_000)); });',
            'test("ok", () => {});',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(hugeAfterRes.status).toBe("ERROR");
    expect(hugeAfterRes.passedCount).toBe(1);
    expect(hugeAfterRes.totalCount).toBe(1);
    expect(hugeAfterRes.stderr).toContain("boom_");

    // 4,097 long-named Python & Node cases with sole failure at index 3200: failing case MUST be retained & rerunnable with explicit truncation notice
    const manyPyRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_many_names.py",
          content: [
            "import unittest",
            "class T(unittest.TestCase): pass",
            'for i in range(4097): setattr(T, "test_" + "a" * 231 + f"{i:04}", lambda self, i=i: self.assertNotEqual(i, 3200, "only failure"))',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(manyPyRes.status).toBe("FAILED");
    expect(manyPyRes.passedCount).toBe(4096);
    expect(manyPyRes.totalCount).toBe(4097);
    expect(manyPyRes.testCases[0].passed).toBe(false);
    expect(manyPyRes.testCases[0].name).toContain("3200");
    expect(manyPyRes.testCases[0].error).toContain("only failure");
    expect(manyPyRes.stderr).toContain("Case list truncated:");

    const manyNodeRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/many_names.test.ts",
          content: [
            'import test from "node:test";',
            'for (let i = 0; i < 4097; i++) test("a".repeat(236) + String(i).padStart(4, "0"), () => { if (i === 3200) throw new Error("only failure"); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(manyNodeRes.status).toBe("FAILED");
    expect(manyNodeRes.passedCount).toBe(4096);
    expect(manyNodeRes.totalCount).toBe(4097);
    expect(manyNodeRes.testCases[0].passed).toBe(false);
    expect(manyNodeRes.testCases[0].name).toContain("3200");
    expect(manyNodeRes.testCases[0].error).toContain("only failure");
    expect(manyNodeRes.stderr).toContain("Case list truncated:");

    // Python daemon child process & closed/None stderr MUST exit cleanly (sys.exit cleanup, no hang or false FAIL)
    const pyDaemonRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      timeoutMs: 8_000,
      workspaceFiles: [
        {
          path: "app.py",
          content: [
            "import multiprocessing as mp, time",
            "def _loop():",
            "    while True: time.sleep(0.1)",
            "def run_bg():",
            '    ctx = mp.get_context("fork")',
            "    ctx.Process(target=_loop, daemon=True).start()",
            "    return 1",
          ].join("\n"),
          readOnly: false,
        },
      ],
      testFiles: [
        {
          path: "tests/test_daemon.py",
          content: [
            "import unittest, sys",
            "from app import run_bg",
            "class T(unittest.TestCase):",
            "    def test_bg(self): self.assertEqual(run_bg(), 1)",
            "    def test_closed_stderr(self): sys.stderr.close()",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(pyDaemonRes.status).toBe("PASSED");
    expect(pyDaemonRes.passedCount).toBe(2);
    expect(pyDaemonRes.totalCount).toBe(2);

    // Python atexit 2.1 MB shutdown output & unpaired surrogate failure never clip/crash structured outcomes
    const pyAtexitRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_atexit.py",
          content: [
            "import unittest, atexit",
            'print("x" * 70_000)',
            'atexit.register(lambda: print("y" * 2_100_000))',
            "class T(unittest.TestCase):",
            "    def test_ok(self): pass",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(pyAtexitRes.status).toBe("PASSED");
    expect(pyAtexitRes.passedCount).toBe(1);
    expect(pyAtexitRes.totalCount).toBe(1);

    const pySurrogateRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/test_surr.py",
          content: [
            "import unittest",
            "class T(unittest.TestCase):",
            "    def test_ok(self): pass",
            '    def test_bad(self): self.fail("\\ud800")',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(pySurrogateRes.status).toBe("FAILED");
    expect(pySurrogateRes.passedCount).toBe(1);
    expect(pySurrogateRes.totalCount).toBe(2);

    // Lossless exact single-test reruns for unpaired surrogates, trailing spaces, and long (>320 char) valid IDs
    const pyCollisionFiles = [{ path: "app.py", content: "x = 1\n", readOnly: false }];
    const pyCollisionTests = [
      {
        path: `tests/${"d".repeat(64)}/test_exact_id.py`,
        content: [
          "import unittest",
          "class T(unittest.TestCase): pass",
          'setattr(T, "test_value\\ud800", lambda self: self.fail("only failure"))',
          'setattr(T, "test_value\\ufffd", lambda self: None)',
          'setattr(T, "test_space ", lambda self: self.fail("space failure"))',
          'setattr(T, "test_space", lambda self: None)',
          'setattr(T, "test_" + "q" * 240, lambda self: self.fail("long failure"))',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const pyCollFull = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyCollisionTests,
    });
    expect(pyCollFull.status).toBe("FAILED");
    expect(pyCollFull.passedCount).toBe(2);
    expect(pyCollFull.totalCount).toBe(5);
    const pySurrId = pyCollFull.testCases.find((c) => c.name.startsWith("ais-u:") && c.name.endsWith("test_value~d800"))!.name;
    const pySpaceId = pyCollFull.testCases.find((c) => c.name.endsWith("test_space "))!.name;
    const pyLongId = pyCollFull.testCases.find((c) => c.name.includes("q".repeat(240)))!.name;
    expect(pyLongId.length).toBeGreaterThan(320);

    for (const [id, msg] of [
      [pySurrId, "only failure"],
      [pySpaceId, "space failure"],
      [pyLongId, "long failure"],
    ] as const) {
      const rr = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: pyCollisionTests,
        testNameFilter: id,
      });
      expect(rr.status).toBe("FAILED");
      expect(rr.passedCount).toBe(0);
      expect(rr.totalCount).toBe(1);
      expect(rr.testCases[0].name).toBe(id);
      expect(rr.testCases[0].error).toContain(msg);
    }

    const nodeCollisionFiles = [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }];
    const nodeCollisionTests = [
      {
        path: `tests/${"d".repeat(64)}/exact_id.test.ts`,
        content: [
          'import test from "node:test";',
          'test("test_value\\uD800", () => { throw new Error("node surr failure"); });',
          'test("test_value\\uFFFD", () => {});',
          'test("test_space ", () => { throw new Error("node space failure"); });',
          'test("test_space", () => {});',
          'test("q".repeat(245), () => { throw new Error("node long failure"); });',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const nodeCollFull = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: nodeCollisionFiles,
      testFiles: nodeCollisionTests,
    });
    expect(nodeCollFull.status).toBe("FAILED");
    expect(nodeCollFull.passedCount).toBe(2);
    expect(nodeCollFull.totalCount).toBe(5);
    const nodeSurrId = nodeCollFull.testCases.find((c) => c.name.endsWith("test_value\ud800"))!.name;
    const nodeSpaceId = nodeCollFull.testCases.find((c) => c.name.endsWith("test_space "))!.name;
    const nodeLongId = nodeCollFull.testCases.find((c) => c.name.includes("q".repeat(245)))!.name;
    expect(nodeLongId.length).toBeGreaterThan(320);

    for (const [id, msg] of [
      [nodeSurrId, "node surr failure"],
      [nodeSpaceId, "node space failure"],
      [nodeLongId, "node long failure"],
    ] as const) {
      const rr = await executeInSandbox({
        language: "typescript",
        mode: "local-fallback",
        workspaceFiles: nodeCollisionFiles,
        testFiles: nodeCollisionTests,
        testNameFilter: id,
      });
      expect(rr.status).toBe("FAILED");
      expect(rr.passedCount).toBe(0);
      expect(rr.totalCount).toBe(1);
      expect(rr.testCases[0].name).toBe(id);
      expect(rr.testCases[0].error).toContain(msg);
    }

    // Python surrogate-pair vs astral code-point IDs stay collision-free via injective `ais-u:` encoding (static AND dynamic)
    const pyPairCollisionTests = [
      {
        path: "tests/test_pair_collision.py",
        content: [
          "import unittest",
          "class T(unittest.TestCase): pass",
          'setattr(T, "test_value\\ud800\\udc00", lambda self: self.fail("pair fails"))',
          'setattr(T, "test_value\\U00010000", lambda self: None)',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const pyPairFull = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyPairCollisionTests,
    });
    expect(pyPairFull.status).toBe("FAILED");
    expect(pyPairFull.passedCount).toBe(1);
    expect(pyPairFull.totalCount).toBe(2);
    const pyPairFailedId = pyPairFull.testCases.find((c) => !c.passed)!.name;
    const pyPairPassedId = pyPairFull.testCases.find((c) => c.passed)!.name;
    expect(pyPairFailedId).not.toBe(pyPairPassedId);
    expect(pyPairFailedId.startsWith("ais-u:")).toBe(true);
    const pyPairRerun = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyPairCollisionTests,
      testNameFilter: pyPairFailedId,
    });
    expect(pyPairRerun.status).toBe("FAILED");
    expect(pyPairRerun.passedCount).toBe(0);
    expect(pyPairRerun.totalCount).toBe(1);
    expect(pyPairRerun.testCases[0].name).toBe(pyPairFailedId);
    expect(pyPairRerun.testCases[0].error).toContain("pair fails");

    // Dynamic disappearing astral ID with surviving surrogate-pair sibling (and reverse) MUST return ERROR, never false PASSED 1/1
    for (const [disappearing, surviving] of [
      ['test_value\\U00010000', 'test_value\\ud800\\udc00'],
      ['test_value\\ud800\\udc00', 'test_value\\U00010000'],
    ] as const) {
      const dynCollisionTests = [
        {
          path: "tests/test_dyn_coll.py",
          content: [
            "import unittest, os",
            "class T(unittest.TestCase): pass",
            `setattr(T, "${surviving}", lambda self: None)`,
            'if not os.getenv("AIS_TEST_FILTER_JSON"):',
            `    setattr(T, "${disappearing}", lambda self: self.fail("disappeared fails"))`,
          ].join("\n"),
          readOnly: true,
        },
      ];
      const dfull = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: dynCollisionTests,
      });
      expect(dfull.status).toBe("FAILED");
      const dfailId = dfull.testCases.find((c) => !c.passed)!.name;
      const drerun = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: dynCollisionTests,
        testNameFilter: dfailId,
      });
      expect(drerun.status).toBe("ERROR");
      expect(drerun.passedCount).toBe(0);
    }

    // Nested Outer.T Python TestCase exposed via alias still works with bare shorthand filter `test_ok`
    const pyNestedRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: [
        {
          path: "tests/test_nested_cls.py",
          content: [
            "import unittest",
            "class Outer:",
            "    class T(unittest.TestCase):",
            "        def test_ok(self): pass",
            "TestT = Outer.T",
          ].join("\n"),
          readOnly: true,
        },
      ],
      testNameFilter: "test_ok",
    });
    expect(pyNestedRes.status).toBe("PASSED");
    expect(pyNestedRes.passedCount).toBe(1);
    expect(pyNestedRes.totalCount).toBe(1);

    // Encoded (`ais-u:`) sibling tests MUST STILL count toward shorthand ambiguity for both `method` and `Class.method` -> ERROR
    const pyEncodedAmbigTests = [
      {
        path: "tests/test_enc_ambig.py",
        content: [
          "import unittest",
          "class A(unittest.TestCase):",
          "    def test_ok(self): pass",
          "class B(unittest.TestCase):",
          '    def test_ok(self): self.fail("B failed")',
          'B.__module__ = "ais-u:generated"',
          'B.__qualname__ = "A"',
        ].join("\n"),
        readOnly: true,
      },
    ];
    for (const shorthand of ["test_ok", "A.test_ok"]) {
      const ambigRes = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: pyEncodedAmbigTests,
        testNameFilter: shorthand,
      });
      expect(ambigRes.status).toBe("ERROR");
      expect(ambigRes.passedCount).toBe(0);
      expect(ambigRes.stderr).toContain("Ambiguous shorthand filter");
    }
    const pyEncodedSurrAmbigTests = [
      {
        path: "tests/test_enc_surr_ambig.py",
        content: [
          "import unittest",
          "class A(unittest.TestCase):",
          "    def test_ok(self): pass",
          "class B(unittest.TestCase):",
          '    def test_ok(self): self.fail("B failed")',
          'B.__qualname__ = "B\\ud800"',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const surrAmbigRes = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyEncodedSurrAmbigTests,
      testNameFilter: "test_ok",
    });
    expect(surrAmbigRes.status).toBe("ERROR");
    expect(surrAmbigRes.passedCount).toBe(0);
    expect(surrAmbigRes.stderr).toContain("Ambiguous shorthand filter");

    // Custom short `id()` (< 2 dots) is injectively encoded (`ais-u:`) so it never bypasses shorthand ambiguity or triggers false PASSED on disappearance
    for (const customId of ["test_ok", "A.test_ok"]) {
      const shortIdAmbigTests = [
        {
          path: "tests/test_short_id.py",
          content: [
            "import unittest",
            "class A(unittest.TestCase):",
            `    def id(self): return ${JSON.stringify(customId)}`,
            "    def test_ok(self): pass",
            "class B(unittest.TestCase):",
            '    def test_ok(self): self.fail("B failed")',
            'B.__module__ = "ais-u:generated"',
            'B.__qualname__ = "A"',
          ].join("\n"),
          readOnly: true,
        },
      ];
      const ambig = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: shortIdAmbigTests,
        testNameFilter: customId,
      });
      expect(ambig.status).toBe("ERROR");
      expect(ambig.passedCount).toBe(0);
      expect(ambig.stderr).toContain("Ambiguous shorthand filter");

      // Disappearing failing test with custom short ID MUST return ERROR on rerun, never run surviving A.test_ok -> PASSED 1/1
      const disappTests = [
        {
          path: "tests/test_short_disapp.py",
          content: [
            "import unittest, os",
            "class A(unittest.TestCase):",
            "    def test_ok(self): pass",
            'if not os.getenv("AIS_TEST_FILTER_JSON"):',
            "    class F(unittest.TestCase):",
            `        def id(self): return ${JSON.stringify(customId)}`,
            '        def test_other(self): self.fail("F failed")',
          ].join("\n"),
          readOnly: true,
        },
      ];
      const df = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: disappTests,
      });
      expect(df.status).toBe("FAILED");
      const failedShortWireId = df.testCases.find((c) => !c.passed)!.name;
      expect(failedShortWireId).toBe(`ais-u:${customId}`);
      const dr = await executeInSandbox({
        language: "python",
        mode: "local-fallback",
        workspaceFiles: pyCollisionFiles,
        testFiles: disappTests,
        testNameFilter: failedShortWireId,
      });
      expect(dr.status).toBe("ERROR");
      expect(dr.passedCount).toBe(0);
    }

    // Python dynamically disappearing full ID MUST NOT suffix-match another method containing the full ID -> ERROR
    const pyDynSpoofTests = [
      {
        path: "tests/test_dyn.py",
        content: [
          "import unittest, os",
          "class T(unittest.TestCase): pass",
          'if not os.getenv("AIS_TEST_FILTER_JSON"):',
          '    setattr(T, "test_value", lambda self: self.fail("failure"))',
          'setattr(T, "test_other._ais_test_0_tests_test_dyn_py.T.test_value", lambda self: None)',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const pyDynFull = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyDynSpoofTests,
    });
    expect(pyDynFull.status).toBe("FAILED");
    const pyDynFailedId = pyDynFull.testCases.find((c) => !c.passed)!.name;
    const pyDynRerun = await executeInSandbox({
      language: "python",
      mode: "local-fallback",
      workspaceFiles: pyCollisionFiles,
      testFiles: pyDynSpoofTests,
      testNameFilter: pyDynFailedId,
    });
    expect(pyDynRerun.status).toBe("ERROR");
    expect(pyDynRerun.passedCount).toBe(0);

    // Direct matchesStructuredTestFilter invariants: reject Node delimiter-in-name suffix spoof & Python prefixed full-ID spoof
    expect(matchesStructuredTestFilter("typescript", "tests/a.test.ts::other::test_ok", "test_ok")).toBe(false);
    expect(matchesStructuredTestFilter("typescript", "tests/a.test.ts::test_ok", "test_ok")).toBe(true);
    expect(
      matchesStructuredTestFilter(
        "python",
        "extra._ais_test_0_tests_test_a_py.T.test_value",
        "_ais_test_0_tests_test_a_py.T.test_value"
      )
    ).toBe(false);
    expect(
      matchesStructuredTestFilter(
        "python",
        "ais-u:_ais_test_0_tests_test_a_py.T.test_ok~d800",
        "test_ok"
      )
    ).toBe(false);
    expect(
      matchesStructuredTestFilter(
        "python",
        "_ais_test_0_tests_test_a_py.Outer.T.test_ok",
        "test_ok"
      )
    ).toBe(true);

    // Marker sideband survives >2.1 MB post-marker shutdown noise across 8 B / 16 KiB / 64 KiB chunks
    const postNoiseBuf = Buffer.from(
      "x".repeat(70_000) +
        "\n" +
        RESULT_MARKER +
        '{"passed":1,"total":1,"cases":[{"name":"T.test_ok","passed":true,"durationMs":1}],"loadErrors":[]}\n' +
        "y".repeat(2_100_000) +
        "\n",
      "utf8"
    );
    for (const chunkSize of [8, 16 * 1024, 64 * 1024]) {
      const cap = createBoundedOutputCapture(2 * 1024 * 1024, 64 * 1024, 1024 * 1024, RESULT_MARKER);
      for (let off = 0; off < postNoiseBuf.length; off += chunkSize) {
        cap.push(postNoiseBuf.subarray(off, Math.min(off + chunkSize, postNoiseBuf.length)));
      }
      expect(cap.isTruncated()).toBe(true);
      const parsed = parseMarkerOutput(cap.toString(), RESULT_MARKER);
      expect(parsed?.passed).toBe(1);
      expect(parsed?.total).toBe(1);
    }

    // Suite with at least one real passing child alongside skipped/todo children still reports PASSED 1/1
    const suiteMixedActive = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/suite_mixed.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/suite_mixed.test.ts",
          content: [
            'import { describe, it } from "node:test";',
            'describe("works", () => {',
            '  it("real", () => {});',
            '  it("disabled", (t) => t.skip(""));',
            "});",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(suiteMixedActive.status).toBe("PASSED");
    expect(suiteMixedActive.passedCount).toBe(1);
    expect(suiteMixedActive.totalCount).toBe(1);

    // Empty-string skip("") and todo("") reasons MUST remain skipped/todo (ERROR 0/0, never PASSED 1/1)
    const emptySkipRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/empty_skip.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/empty_skip.test.ts",
          content: 'import test from "node:test";\ntest("works", (t) => { t.skip(""); });\n',
          readOnly: true,
        },
      ],
    });
    expect(emptySkipRes.status).toBe("ERROR");
    expect(emptySkipRes.totalCount).toBe(0);

    const emptyTodoRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/empty_todo.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/empty_todo.test.ts",
          content: 'import test from "node:test";\ntest("works", (t) => { t.todo(""); });\n',
          readOnly: true,
        },
      ],
    });
    expect(emptyTodoRes.status).toBe("ERROR");
    expect(emptyTodoRes.totalCount).toBe(0);

    // Root after() ENOENT error redacts host temp workspace path from LOAD_ERROR output
    const afterEnoent = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/after_enoent.test.ts",
          content: [
            'import test, { after } from "node:test";',
            'import { readFileSync } from "node:fs";',
            'after(() => { readFileSync(new URL("./missing.json", import.meta.url)); });',
            'test("ok", () => {});',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(afterEnoent.status).toBe("ERROR");
    expect(afterEnoent.stderr).toContain("<workspace>");
    expect(afterEnoent.stderr).not.toContain("ais-sandbox-");
  }, 45_000);

  it("handles native node:test filtering across CJS, .only/.describe aliases, async suites, callback (t, done), named exports, todo failures, and leading-space names", async () => {
    const noopWs = [{ path: "src/noop.ts", content: "export const ok = true;\n", readOnly: false }];

    // 1. describe.only failing suite must stay FAILED (never false PASSED)
    const describeOnlyRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/only.test.ts::works",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/only.test.ts",
          content:
            'import { describe, it } from "node:test";\ndescribe.only("works", () => { it("bad", () => { throw new Error("must fail"); }); });\n',
          readOnly: true,
        },
      ],
    });
    expect(describeOnlyRes.status).toBe("FAILED");
    expect(describeOnlyRes.passedCount).toBe(0);
    expect(describeOnlyRes.totalCount).toBe(1);

    // 2. test.only / test.describe aliases must respect filter and never pass nonexistent filter
    const testOnlyMissing = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/alias.test.ts::missing",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/alias.test.ts",
          content:
            'import test, { it } from "node:test";\ntest.only("different", () => {});\ntest.describe("group", () => { it("child", () => { throw new Error("broken"); }); });\n',
          readOnly: true,
        },
      ],
    });
    expect(testOnlyMissing.status).toBe("ERROR");
    expect(testOnlyMissing.totalCount).toBe(0);

    const testDescribeGroup = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/alias2.test.ts::group",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/alias2.test.ts",
          content:
            'import test, { it } from "node:test";\ntest.describe("group", () => { it("child", () => { throw new Error("broken"); }); });\n',
          readOnly: true,
        },
      ],
    });
    expect(testDescribeGroup.status).toBe("FAILED");
    expect(testDescribeGroup.passedCount).toBe(0);
    expect(testDescribeGroup.totalCount).toBe(1);

    // 3. Callback-style (t, done) preserves callback arity for both passing and timing-out cases
    const cbPass = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/cb.test.ts::works",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/cb.test.ts",
          content:
            'import test from "node:test";\ntest("works", (_t, done) => { setTimeout(done, 5); });\n',
          readOnly: true,
        },
      ],
    });
    expect(cbPass.status).toBe("PASSED");
    expect(cbPass.passedCount).toBe(1);
    expect(cbPass.totalCount).toBe(1);

    const cbTimeout = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/cb_to.test.ts::works",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/cb_to.test.ts",
          content:
            'import test from "node:test";\ntest("works", { timeout: 25 }, (_t, _done) => {});\n',
          readOnly: true,
        },
      ],
    });
    expect(cbTimeout.status).toBe("FAILED");
    expect(cbTimeout.passedCount).toBe(0);
    expect(cbTimeout.totalCount).toBe(1);

    // 4. Async suite must not leak nesting into sibling top-level test
    const asyncSuite = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/async.test.ts::works",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/async.test.ts",
          content: [
            'import { describe, it, test } from "node:test";',
            'describe("works", async () => { await Promise.resolve(); it("inside", () => {}); });',
            'test("other", () => { throw new Error("other ran"); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(asyncSuite.status).toBe("PASSED");
    expect(asyncSuite.passedCount).toBe(1);
    expect(asyncSuite.totalCount).toBe(1);

    // 5. CommonJS require("node:test") respects exact filtering and zero-match
    const cjsTests = [
      {
        path: "tests/cjs.test.js",
        content: [
          'const test = require("node:test");',
          'test("works", () => {});',
          'test("other", () => { throw new Error("other ran"); });',
        ].join("\n"),
        readOnly: true,
      },
    ];
    const cjsExact = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/cjs.test.js::works",
      workspaceFiles: [{ path: "src/noop.js", content: "module.exports = {};\n", readOnly: false }],
      testFiles: cjsTests,
    });
    expect(cjsExact.status).toBe("PASSED");
    expect(cjsExact.passedCount).toBe(1);
    expect(cjsExact.totalCount).toBe(1);

    const cjsMissing = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/cjs.test.js::missing",
      workspaceFiles: [{ path: "src/noop.js", content: "module.exports = {};\n", readOnly: false }],
      testFiles: cjsTests,
    });
    expect(cjsMissing.status).toBe("ERROR");
    expect(cjsMissing.totalCount).toBe(0);

    // 6. Named exports (skip, todo, only, assert), function-named tests, and failing test.todo
    const exportsAndTodo = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/exports.test.ts::works",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/exports.test.ts",
          content: [
            'import { test, skip, todo, only, assert } from "node:test";',
            "void skip; void todo; void only; void assert;",
            "test(function works() {});",
            "test(function other() { throw new Error('other ran'); });",
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(exportsAndTodo.status).toBe("PASSED");
    expect(exportsAndTodo.passedCount).toBe(1);
    expect(exportsAndTodo.totalCount).toBe(1);

    const todoUnfiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/todo.test.ts",
          content: [
            'import test from "node:test";',
            'test("works", () => {});',
            'test.todo("other", () => { throw new Error("expected failure"); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(todoUnfiltered.status).toBe("PASSED");
    expect(todoUnfiltered.passedCount).toBe(1);
    expect(todoUnfiltered.totalCount).toBe(1);

    // 7. Leading-space distinct test name must not collapse onto trimmed name
    const spaceDistinct = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/space.test.ts:: works",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/space.test.ts",
          content: [
            'import test from "node:test";',
            'test("works", () => {});',
            'test(" works", () => { throw new Error("distinct space test"); });',
          ].join("\n"),
          readOnly: true,
        },
      ],
    });
    expect(spaceDistinct.status).toBe("FAILED");
    expect(spaceDistinct.passedCount).toBe(0);
    expect(spaceDistinct.totalCount).toBe(1);
    expect(spaceDistinct.testCases.map((c) => c.name)).toEqual(["tests/space.test.ts:: works"]);

    // 8. Punctuation-rich valid Node test names (apostrophe, ?, %, <anonymous>) rerun cleanly
    const punctName = "doesn't crash? 50% <anonymous>";
    const punctRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: `tests/punct.test.ts::${punctName}`,
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/punct.test.ts",
          content: `import test from "node:test";\ntest(${JSON.stringify(punctName)}, () => {});\n`,
          readOnly: true,
        },
      ],
    });
    expect(punctRes.status).toBe("PASSED");
    expect(punctRes.passedCount).toBe(1);
    expect(punctRes.totalCount).toBe(1);
    expect(punctRes.testCases.map((c) => c.name)).toEqual([`tests/punct.test.ts::${punctName}`]);

    // 9. Test named after its own file is reported & rerunnable (not mistaken for synthetic file event)
    const sameNameRes = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/same.test.ts",
          content: 'import test from "node:test";\ntest("same.test.ts", () => {});\n',
          readOnly: true,
        },
      ],
    });
    expect(sameNameRes.status).toBe("PASSED");
    expect(sameNameRes.testCases.map((c) => c.name)).toEqual(["tests/same.test.ts::same.test.ts"]);

    const sameNameFiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/same.test.ts::same.test.ts",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/same.test.ts",
          content: 'import test from "node:test";\ntest("same.test.ts", () => {});\n',
          readOnly: true,
        },
      ],
    });
    expect(sameNameFiltered.status).toBe("PASSED");
    expect(sameNameFiltered.passedCount).toBe(1);
    expect(sameNameFiltered.totalCount).toBe(1);

    // 10. TODO-only official file alongside a passing file does not trigger spurious empty-file ERROR
    const todoOnlySecondFile = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: noopWs,
      testFiles: [
        {
          path: "tests/pass.test.ts",
          content: 'import test from "node:test";\ntest("ok", () => {});\n',
          readOnly: true,
        },
        {
          path: "tests/todo_only.test.ts",
          content: 'import test from "node:test";\ntest.todo("pending", () => { throw new Error("todo"); });\n',
          readOnly: true,
        },
      ],
    });
    expect(todoOnlySecondFile.status).toBe("PASSED");
    expect(todoOnlySecondFile.passedCount).toBe(1);
    expect(todoOnlySecondFile.totalCount).toBe(1);
  }, 45_000);

  it("attributes helper-registered TypeScript tests to their authoritative official entry file across single and multi-file suites", async () => {
    // Case A: Single official test file registering tests through a helper module
    const helperWorkspace = [
      {
        path: "tests/helpers.ts",
        content: 'import test from "node:test";\nexport const check = (n: string, f: () => void) => test(n, f);\n',
        readOnly: true,
      },
    ];
    const singleHelperTest = [
      {
        path: "tests/a.test.ts",
        content: 'import { check } from "./helpers.ts";\ncheck("adds", () => {});\n',
        readOnly: true,
      },
    ];
    const singleUnfiltered = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: helperWorkspace,
      testFiles: singleHelperTest,
    });
    expect(singleUnfiltered.status).toBe("PASSED");
    expect(singleUnfiltered.testCases.map((c) => c.name)).toEqual(["tests/a.test.ts::adds"]);

    const singleRerun = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/a.test.ts::adds",
      workspaceFiles: helperWorkspace,
      testFiles: singleHelperTest,
    });
    expect(singleRerun.status).toBe("PASSED");
    expect(singleRerun.passedCount).toBe(1);
    expect(singleRerun.totalCount).toBe(1);

    // Case B: Two official files where b.test.ts calls a helper exported from a.test.ts
    const crossHelperTests = [
      {
        path: "tests/a.test.ts",
        content: [
          'import test from "node:test";',
          "export function register(ok: boolean) {",
          '  test("works", () => { if (!ok) throw new Error("broken"); });',
          "}",
          'if (process.argv[1]?.endsWith("a.test.ts")) register(true);',
        ].join("\n"),
        readOnly: true,
      },
      {
        path: "tests/b.test.ts",
        content: [
          'import test from "node:test";',
          'import { register } from "./a.test.ts";',
          'test("smoke", () => {});',
          "register(false);",
        ].join("\n"),
        readOnly: true,
      },
    ];
    const crossFull = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: crossHelperTests,
    });
    expect(crossFull.status).toBe("FAILED");
    expect(crossFull.passedCount).toBe(2);
    expect(crossFull.totalCount).toBe(3);
    expect(crossFull.testCases.map((c) => `${c.name}:${c.passed}`).sort()).toEqual([
      "tests/a.test.ts::works:true",
      "tests/b.test.ts::smoke:true",
      "tests/b.test.ts::works:false",
    ]);

    const rerunFailed = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "tests/b.test.ts::works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const x = 1;\n", readOnly: false }],
      testFiles: crossHelperTests,
    });
    expect(rerunFailed.status).toBe("FAILED");
    expect(rerunFailed.passedCount).toBe(0);
    expect(rerunFailed.totalCount).toBe(1);
    expect(rerunFailed.testCases.map((c) => c.name)).toEqual(["tests/b.test.ts::works"]);
  }, 45_000);

  it("reports multi-file bare-filter premature exit and missing manifest test files as ERROR", async () => {
    // 1. Multi-file bare filter where second matching test calls process.exit(0) -> ERROR (never false PASSED)
    const bareCrash = await executeInSandbox({
      language: "typescript",
      mode: "local-fallback",
      testNameFilter: "works",
      workspaceFiles: [{ path: "src/noop.ts", content: "export const ok = true;\n", readOnly: false }],
      testFiles: [
        {
          path: "tests/a.test.ts",
          content: 'import test from "node:test";\ntest("works", () => {});\n',
          readOnly: true,
        },
        {
          path: "tests/b.test.ts",
          content: 'import test from "node:test";\ntest("works", () => { process.exit(0); });\n',
          readOnly: true,
        },
      ],
    });
    expect(bareCrash.status).toBe("ERROR");

    // 2. Missing explicit official test file in Node runner manifest -> ERROR with loadError
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ais-missing-manifest-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "tests/present.test.mjs"),
        'import test from "node:test";\ntest("ok", () => {});\n'
      );
      const runnerPath = path.join(tmpDir, "_ais_runner.mjs");
      fs.writeFileSync(
        runnerPath,
        buildNodeRunnerScript(RESULT_MARKER, ["tests/present.test.mjs", "tests/missing.test.mjs"])
      );
      let stdout = "";
      let exitCode = 0;
      try {
        stdout = execFileSync(process.execPath, [runnerPath], {
          cwd: tmpDir,
          encoding: "utf8",
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stdout?: string };
        exitCode = e.status ?? 1;
        stdout = e.stdout ?? "";
      }
      expect(exitCode).toBe(1);
      const parsed = parseMarkerOutput(stdout, RESULT_MARKER);
      expect(parsed).not.toBeNull();
      expect(parsed?.passed).toBe(1);
      expect(parsed?.total).toBe(1);
      expect(parsed?.loadErrors?.some((m) => m.includes("tests/missing.test.mjs"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
