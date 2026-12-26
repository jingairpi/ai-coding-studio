import { describe, expect, it } from "vitest";
import {
  buildGoExactTestRegex,
  executeInSandbox,
  parseGoTestJsonOutput,
} from "../src/index.ts";

describe("packages/sandbox — Go runner", () => {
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
});
