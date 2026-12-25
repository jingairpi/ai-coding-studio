import { describe, expect, it } from "vitest";
import { executeInSandbox, parseGoTestJsonOutput } from "../src/index.ts";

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

  it("rejects reserved runner filenames from candidate files (DV-01)", async () => {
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
});
