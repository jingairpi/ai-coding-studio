"use client";

import { CheckCircle2, Loader2, Play, Terminal, XCircle } from "lucide-react";
import type { CandidateRun } from "./types";

interface TestResultsPaneProps {
  drawerHeight: number;
  latestRun: CandidateRun | null;
  running: boolean;
  runningFilter: string | null;
  onRunSingleTest: (testName: string) => void;
}

export function TestResultsPane({
  drawerHeight,
  latestRun,
  running,
  runningFilter,
  onRunSingleTest,
}: TestResultsPaneProps) {
  return (
    <div
      style={{ height: `${drawerHeight}px` }}
      className="shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col"
    >
      <div className="h-8 px-3 border-b border-slate-800 flex items-center justify-between text-xs bg-slate-900/80">
        <span className="flex items-center gap-1.5 font-medium text-slate-300">
          <Terminal className="h-3.5 w-3.5 text-emerald-400" />
          Visible Test Runner
          {latestRun?.testNameFilter && (
            <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 font-mono text-[10px]">
              filter: {latestRun.testNameFilter}
            </span>
          )}
        </span>
        {latestRun && (
          <div className="flex items-center gap-2 font-mono text-[11px]" data-testid="test-run-summary">
            <span
              className={
                latestRun.status === "PASSED"
                  ? "text-emerald-400 font-semibold"
                  : "text-rose-400 font-semibold"
              }
            >
              {latestRun.status} ({latestRun.passedCount}/{latestRun.totalCount})
            </span>
            <span className="text-slate-500">{latestRun.durationMs}ms</span>
            <span className="text-slate-500">{latestRun.sandboxMode}</span>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-3 font-mono text-xs space-y-2">
        {!latestRun ? (
          <div className="text-slate-500">
            Click &quot;Run Visible Tests&quot; to run the visible test suite, or click Run next to
            any individual test case.
          </div>
        ) : (
          <>
            {latestRun.totalCount > latestRun.testCases.length && (
              <div className="rounded bg-amber-950/40 border border-amber-800/60 px-2.5 py-1.5 text-[11px] font-sans text-amber-200">
                Showing {latestRun.testCases.length} of {latestRun.totalCount} test cases (failing
                cases prioritized; {latestRun.totalCount - latestRun.testCases.length} additional
                case(s) omitted due to the 768 KiB structured output budget).
              </div>
            )}
            {latestRun.testCases.length > 0 && (
              <div className="grid grid-cols-1 gap-1">
                {latestRun.testCases.map((tc, idx) => (
                  <div
                    key={idx}
                    className="flex items-start justify-between gap-2 rounded bg-slate-900 px-2.5 py-1.5 border border-slate-800"
                  >
                    <div className="flex items-start gap-2 min-w-0">
                      {tc.passed ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 mt-0.5 shrink-0" />
                      ) : (
                        <XCircle className="h-3.5 w-3.5 text-rose-400 mt-0.5 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <div className="text-slate-200 truncate">{tc.name}</div>
                        {tc.error && (
                          <pre className="text-[11px] text-rose-300 whitespace-pre-wrap mt-1">
                            {tc.error}
                          </pre>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid={`run-single-test-${idx}`}
                      disabled={running}
                      onClick={() => onRunSingleTest(tc.name)}
                      className="shrink-0 inline-flex items-center gap-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2 py-0.5 text-[10px] font-sans text-slate-200 cursor-pointer"
                    >
                      {running && runningFilter === tc.name ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                      ) : (
                        <Play className="h-2.5 w-2.5" />
                      )}
                      Run
                    </button>
                  </div>
                ))}
              </div>
            )}
            {latestRun.stderr && (
              <pre className="text-rose-300 whitespace-pre-wrap bg-rose-950/30 p-2 rounded border border-rose-900/50">
                {latestRun.stderr}
              </pre>
            )}
          </>
        )}
      </div>
    </div>
  );
}
