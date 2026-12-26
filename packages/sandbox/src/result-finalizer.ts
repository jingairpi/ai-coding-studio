import type { Language } from "@ais/shared";
import {
  matchesGoTestFilter,
  matchesGoTestParentFilter,
  matchesStructuredTestFilter,
  parseGoTestFilter,
  parseGoTestJsonOutput,
  parseMarkerOutput,
} from "./runners.ts";
import type { ResolvedSandboxMode, SandboxExecutionResult } from "./types.ts";

export interface FinalizeSandboxResultParams {
  language: Language;
  sandboxMode: ResolvedSandboxMode;
  rawStdout: string;
  displayStdout: string;
  displayStderr: string;
  exitCode: number;
  durationMs: number;
  stdoutTruncated: boolean;
  resultMarker: string;
  safeFilter?: string;
  maxOutputBytes: number;
  formatOutput: (raw: string, maxBytes: number) => string;
}

/**
 * Single shared result parser & fail-closed status classifier used by both
 * local/Docker (`executor.ts`) and Kubernetes Pod (`k8s-executor.ts`) runners.
 */
export function finalizeSandboxResult(
  params: FinalizeSandboxResultParams
): SandboxExecutionResult {
  const {
    language,
    sandboxMode,
    rawStdout,
    displayStdout,
    displayStderr,
    exitCode,
    durationMs,
    stdoutTruncated,
    resultMarker,
    safeFilter,
    maxOutputBytes,
    formatOutput,
  } = params;

  if (language === "go") {
    const parsed = parseGoTestJsonOutput(rawStdout);
    const parsedGoFilter = safeFilter ? parseGoTestFilter(safeFilter) : null;
    const rootGoTestName =
      parsedGoFilter && !parsedGoFilter.packageName && parsedGoFilter.testName.includes("/")
        ? parsedGoFilter.testName.split("/")[0]
        : null;
    const ownCasePkgs = (key: string): string[] =>
      Object.prototype.hasOwnProperty.call(parsed.casePackages, key)
        ? parsed.casePackages[key]
        : [];
    const exactGoHit =
      !safeFilter ||
      parsed.cases.some((c) => matchesGoTestFilter(c.name, safeFilter)) ||
      (parsed.total > 0 &&
        ownCasePkgs(safeFilter).length > 0 &&
        parsed.cases.some((c) => matchesGoTestParentFilter(c.name, safeFilter)));
    const matchedGoPkgs = new Set(
      safeFilter
        ? [...ownCasePkgs(safeFilter), ...(rootGoTestName ? ownCasePkgs(rootGoTestName) : [])]
        : []
    );
    const ambiguousGoBareFilter = Boolean(
      safeFilter && parsedGoFilter && !parsedGoFilter.packageName && matchedGoPkgs.size > 1
    );
    const effectiveGoLoadErrors =
      safeFilter && parsed.total > 0 && exactGoHit
        ? parsed.loadErrorItems
            .filter(
              (e) =>
                !e.isBuildFail ||
                !e.pkg ||
                matchedGoPkgs.size === 0 ||
                matchedGoPkgs.has(e.pkg)
            )
            .map((e) => e.message)
        : parsed.loadErrors;
    const hasGoLoadErrors = effectiveGoLoadErrors.length > 0;
    const unrelatedPkgBuildFailure =
      Boolean(safeFilter) &&
      exactGoHit &&
      !hasGoLoadErrors &&
      !ambiguousGoBareFilter &&
      !stdoutTruncated &&
      parsed.loadErrorItems.some((e) => e.isBuildFail);
    const status =
      stdoutTruncated ||
      parsed.total === 0 ||
      !exactGoHit ||
      hasGoLoadErrors ||
      ambiguousGoBareFilter
        ? "ERROR"
        : parsed.passed === parsed.total && (exitCode === 0 || unrelatedPkgBuildFailure)
          ? "PASSED"
          : "FAILED";
    const truncatedGoNote = stdoutTruncated
      ? "Go structured test output exceeded the 2 MiB capture limit and was truncated; complete test outcomes cannot be verified."
      : "";
    const zeroMatchNote =
      !stdoutTruncated && (parsed.total === 0 || !exactGoHit) && safeFilter
        ? `No test matched exact filter "${safeFilter}".`
        : "";
    const ambiguityGoNote = ambiguousGoBareFilter
      ? `Ambiguous exact filter "${safeFilter}" matched ${matchedGoPkgs.size} packages (${[...matchedGoPkgs].sort().join(", ")}); use a package-qualified filter (<pkg>::<TestName>).`
      : "";
    const goLoadErrText = hasGoLoadErrors ? effectiveGoLoadErrors.join("\n") : "";
    return {
      status,
      sandboxMode,
      passedCount: parsed.passed,
      totalCount: parsed.total,
      exitCode,
      durationMs,
      stdout: formatOutput(parsed.cleanedStdout, maxOutputBytes),
      stderr: [truncatedGoNote, zeroMatchNote, ambiguityGoNote, goLoadErrText, displayStderr]
        .filter(Boolean)
        .join("\n"),
      testCases: parsed.cases,
    };
  }

  const parsed = parseMarkerOutput(rawStdout, resultMarker);
  if (!parsed) {
    return {
      status: "ERROR",
      sandboxMode,
      passedCount: 0,
      totalCount: 0,
      exitCode,
      durationMs,
      stdout: displayStdout,
      stderr: displayStderr || "Runner did not produce structured test output.",
      testCases: [],
    };
  }

  const hasLoadErrors = (parsed.loadErrors?.length ?? 0) > 0;
  const filterMismatch = Boolean(
    safeFilter &&
      parsed.total > 0 &&
      (parsed.cases.length === 0 ||
        parsed.cases.some((c) => !matchesStructuredTestFilter(language, c.name, safeFilter)))
  );
  const status =
    parsed.total === 0 || hasLoadErrors || filterMismatch
      ? "ERROR"
      : parsed.passed === parsed.total && exitCode === 0
        ? "PASSED"
        : "FAILED";
  const zeroMatchNote =
    parsed.total === 0 && safeFilter ? `No test matched exact filter "${safeFilter}".` : "";
  const mismatchNote = filterMismatch
    ? `Filtered test run returned case identifier(s) that did not match exact filter "${safeFilter}".`
    : "";
  const loadErrText = hasLoadErrors ? parsed.loadErrors!.join("\n") : "";
  const truncatedCasesNote =
    (parsed.truncatedCases ?? 0) > 0
      ? `Case list truncated: ${parsed.truncatedCases} additional test case(s) omitted to stay within the 768 KiB structured result budget (failing cases prioritized).`
      : "";

  return {
    status,
    sandboxMode,
    passedCount: parsed.passed,
    totalCount: parsed.total,
    exitCode,
    durationMs,
    stdout: formatOutput(parsed.cleanedStdout, maxOutputBytes),
    stderr: [zeroMatchNote, mismatchNote, loadErrText, truncatedCasesNote, displayStderr]
      .filter(Boolean)
      .join("\n"),
    testCases: parsed.cases,
  };
}
