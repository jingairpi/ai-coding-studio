import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { executeInSandbox } from "../src/index.ts";
import { buildNodeRunnerScript, parseMarkerOutput, RESULT_MARKER } from "../src/runners.ts";

describe("packages/sandbox — Node / TypeScript runner", () => {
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

  it("preserves file-qualified TypeScript test identity, ambiguity detection, and suite exclusion rules", async () => {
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

  it("bounds oversized Node failures, 4097-case truncation, and exact surrogate/space/long-path reruns", async () => {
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

  it("frames result marker cleanly after unterminated stdout, large stdout, and multibyte UTF-8 output", async () => {
    const scenarios = [
      {
        name: "unterminated stdout without trailing newline",
        code: 'import test from "node:test";\ntest("no_nl", () => { process.stdout.write("done"); });\n',
        expectInStdout: "done",
      },
      {
        name: "20 KiB stdout bounded cleanly with truncation notice",
        code: 'import test from "node:test";\ntest("big_out", () => { process.stdout.write("A".repeat(20_480)); });\n',
        expectInStdout: "[stdout truncated at 16 KiB]",
      },
      {
        name: "exact 16 KiB chunk followed by 5-byte chunk still emits truncation notice",
        code: 'import test from "node:test";\ntest("exact_boundary", () => { process.stdout.write("A".repeat(16384)); process.stdout.write("extra"); });\n',
        expectInStdout: "[stdout truncated at 16 KiB]",
      },
      {
        name: "non-aligned multibyte UTF-8 stdout truncated cleanly without U+FFFD replacement chars",
        code: 'import test from "node:test";\ntest("utf8_out", () => { process.stdout.write("x" + "🚀".repeat(5_000)); });\n',
        expectInStdout: "[stdout truncated at 16 KiB]",
      },
    ];
    for (const sc of scenarios) {
      const res = await executeInSandbox({
        language: "typescript",
        mode: "local-fallback",
        workspaceFiles: [{ path: "app.ts", content: "export const ok = true;\n", readOnly: false }],
        testFiles: [{ path: "tests/stdout_framing.test.ts", content: sc.code, readOnly: true }],
      });
      expect(res.status, sc.name).toBe("PASSED");
      expect(res.passedCount, sc.name).toBe(1);
      expect(res.totalCount, sc.name).toBe(1);
      expect(res.stdout, sc.name).toContain(sc.expectInStdout);
      expect(res.stdout, sc.name).not.toContain("\uFFFD");
    }
  });
});
