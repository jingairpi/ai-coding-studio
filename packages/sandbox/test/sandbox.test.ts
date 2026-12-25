import { describe, expect, it } from "vitest";
import {
  buildGoExactTestRegex,
  executeInSandbox,
  isDockerInfraFailure,
  parseGoTestJsonOutput,
} from "../src/index.ts";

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
});
