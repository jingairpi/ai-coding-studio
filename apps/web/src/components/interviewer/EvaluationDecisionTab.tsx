"use client";

import type { Dispatch, FormEvent, SetStateAction } from "react";
import { ShieldAlert, Sparkles } from "lucide-react";
import type { DimensionOverride, SessionDetail } from "./types";

interface EvaluationDecisionTabProps {
  session: SessionDetail;
  overrides: Record<string, DimensionOverride>;
  setOverrides: Dispatch<SetStateAction<Record<string, DimensionOverride>>>;
  previewFinalScore: number | null;
  decision: string;
  interviewerSummary: string;
  decisionRationale: string;
  submittingDecision: boolean;
  onRetryEvaluation: () => void;
  onJumpToEvidence: (ref: string) => void;
  onDecisionChange: (val: string) => void;
  onInterviewerSummaryChange: (val: string) => void;
  onDecisionRationaleChange: (val: string) => void;
  onSubmitDecision: (e: FormEvent) => void;
}

export function EvaluationDecisionTab({
  session,
  overrides,
  setOverrides,
  previewFinalScore,
  decision,
  interviewerSummary,
  decisionRationale,
  submittingDecision,
  onRetryEvaluation,
  onJumpToEvidence,
  onDecisionChange,
  onInterviewerSummaryChange,
  onDecisionRationaleChange,
  onSubmitDecision,
}: EvaluationDecisionTabProps) {
  if (!session.evaluation) {
    return (
      <div className="space-y-4">
        <div className="bg-white rounded-xl border border-slate-200 p-10 text-center space-y-2">
          <Sparkles className="h-8 w-8 text-indigo-500 mx-auto" />
          <h2 className="font-semibold text-slate-900">Automated Evaluation Pending</h2>
          <p className="text-xs text-slate-500">
            Once the candidate submits (or you end the interview), hidden tests and grounded rubric
            evaluation run automatically.
          </p>
        </div>
      </div>
    );
  }

  const evaluation = session.evaluation;

  return (
    <div className="space-y-4">
      <div className="space-y-4">
        {evaluation.status === "FAILED" && (
          <div className="bg-rose-50 rounded-xl border border-rose-200 p-4 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-800">
            <div>
              <div className="font-semibold flex items-center gap-1.5">
                <ShieldAlert className="h-4 w-4" /> Automated Evaluation Failed — Manual Scoring
                Available
              </div>
              <p className="mt-1">{evaluation.errorMessage}</p>
            </div>
            <button
              type="button"
              onClick={onRetryEvaluation}
              className="rounded-lg bg-rose-600 text-white px-3 py-1.5 font-medium cursor-pointer"
            >
              Retry Evaluation
            </button>
          </div>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left: Compact KPI strip + Rubric Dimensions immediately above the fold */}
          <div className="lg:col-span-7 space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
              {[
                {
                  label: "AI Score",
                  value:
                    evaluation.aiWeightedScore !== null
                      ? `${evaluation.aiWeightedScore.toFixed(1)}`
                      : "—",
                  testId: "eval-ai-score",
                },
                {
                  label: "Hidden Tests",
                  value: (() => {
                    const m = evaluation.deterministicMetrics;
                    if (m.hiddenApplicable === false) return "N/A";
                    const base = `${m.hiddenPassed ?? 0}/${m.hiddenTotal ?? 0}`;
                    return m.hiddenStatus &&
                      m.hiddenStatus !== "PASSED" &&
                      m.hiddenStatus !== "FAILED"
                      ? `${base} (${m.hiddenStatus})`
                      : base;
                  })(),
                  testId: "eval-hidden-tests",
                },
                {
                  label: "Visible Tests",
                  value: (() => {
                    const m = evaluation.deterministicMetrics;
                    const base = `${m.visiblePassed ?? 0}/${m.visibleTotal ?? 0}`;
                    return m.visibleStatus &&
                      m.visibleStatus !== "PASSED" &&
                      m.visibleStatus !== "FAILED"
                      ? `${base} (${m.visibleStatus})`
                      : base;
                  })(),
                  testId: "eval-visible-tests",
                },
                {
                  label: "Hunks Kept/Undid",
                  value: `${evaluation.deterministicMetrics.hunksKept ?? 0}/${evaluation.deterministicMetrics.hunksUndone ?? 0}`,
                  testId: "eval-hunk-review",
                },
                {
                  label: "AI Applies",
                  value: `${evaluation.deterministicMetrics.aiApplyCount ?? 0}`,
                  testId: "eval-ai-applies",
                },
              ].map((kpi) => (
                <div key={kpi.label} className="bg-white rounded-xl border border-slate-200 px-3 py-2.5">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">
                    {kpi.label}
                  </div>
                  <div
                    data-testid={kpi.testId}
                    className="text-base font-semibold text-slate-900 tabular-nums mt-0.5"
                  >
                    {kpi.value}
                  </div>
                </div>
              ))}
            </div>

            {/* Rubric Dimension Cards */}
            <div className="space-y-2.5">
              {session.rubricSnapshot.map((dim) => {
                const dimPhaseId = dim.phaseId;
                const isApplicable =
                  !dimPhaseId || (session.revealedPhaseIds ?? []).includes(dimPhaseId);
                const aiDim = evaluation.aiDimensionScores.find((d) => d.dimensionKey === dim.key);
                const hasGroundedAi = Boolean(aiDim && !aiDim.insufficientEvidence);
                const overrideEntry = overrides[dim.key];
                const currentVal: number | "" =
                  overrideEntry?.score !== undefined
                    ? overrideEntry.score
                    : hasGroundedAi
                      ? aiDim!.score
                      : "";
                return (
                  <div
                    key={dim.key}
                    className={`bg-white rounded-xl border border-slate-200 p-3.5 space-y-1.5 text-xs ${
                      !isApplicable ? "opacity-60" : ""
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="font-semibold text-slate-900">{dim.name}</span>
                        <span className="ml-1.5 text-slate-400">({dim.weight}%)</span>
                        {!isApplicable && (
                          <span className="ml-2 px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px]">
                            N/A (Phase Unrevealed)
                          </span>
                        )}
                      </div>
                      {isApplicable && (
                        <div className="flex items-center gap-3">
                          <span className="text-slate-500">
                            AI:{" "}
                            <strong className="text-slate-800">
                              {hasGroundedAi ? `${aiDim!.score}/4` : "Insufficient evidence"}
                            </strong>
                          </span>
                          <label className="flex items-center gap-1.5 font-medium text-indigo-700">
                            Score:
                            <select
                              data-testid={`override-score-${dim.key}`}
                              disabled={session.status === "DECIDED"}
                              value={currentVal}
                              onChange={(e) =>
                                setOverrides((prev) => ({
                                  ...prev,
                                  [dim.key]: {
                                    score: Number(e.target.value),
                                    note: prev[dim.key]?.note ?? "",
                                  },
                                }))
                              }
                              className="rounded border border-indigo-300 bg-indigo-50 disabled:opacity-50 px-2 py-0.5 text-xs font-semibold"
                            >
                              {currentVal === "" && <option value="">Select…</option>}
                              <option value={1}>1 / 4</option>
                              <option value={2}>2 / 4</option>
                              <option value={3}>3 / 4</option>
                              <option value={4}>4 / 4</option>
                            </select>
                          </label>
                        </div>
                      )}
                    </div>

                    <p className="text-slate-600">{aiDim?.rationale}</p>
                    {isApplicable && (
                      <input
                        type="text"
                        data-testid={`override-note-${dim.key}`}
                        disabled={session.status === "DECIDED"}
                        placeholder="Optional override rationale..."
                        value={overrides[dim.key]?.note ?? ""}
                        onChange={(e) => {
                          const nextNote = e.target.value;
                          setOverrides((prev) => {
                            const existingScore =
                              prev[dim.key]?.score ?? (hasGroundedAi ? aiDim!.score : undefined);
                            return {
                              ...prev,
                              [dim.key]: { score: existingScore, note: nextNote },
                            };
                          });
                        }}
                        className="w-full rounded border border-slate-200 bg-slate-50 disabled:opacity-50 px-2 py-1 text-[11px] text-slate-700"
                      />
                    )}
                    {aiDim && aiDim.evidenceRefs.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {aiDim.evidenceRefs.map((ref, idx) => {
                          const isJumpable =
                            ref.startsWith("file:") ||
                            ref.startsWith("run:") ||
                            ref.startsWith("chat:");
                          return isJumpable ? (
                            <button
                              key={idx}
                              type="button"
                              data-testid="evidence-ref-btn"
                              onClick={() => onJumpToEvidence(ref)}
                              title="Click to jump directly to this evidence in Replay view"
                              className="px-2 py-0.5 rounded bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 font-mono text-[10px] text-indigo-700 cursor-pointer transition"
                            >
                              ↗ {ref}
                            </button>
                          ) : (
                            <span
                              key={idx}
                              className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 font-mono text-[10px] text-slate-700"
                            >
                              {ref}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Grounded AI Summary, Strengths & Risks */}
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2.5 text-xs">
              <div className="flex items-center justify-between">
                <h3 className="font-semibold text-slate-900">AI Grounded Summary</h3>
                <span className="text-[11px] text-slate-400">
                  Evaluator: {session.evaluatorModel.name}
                </span>
              </div>
              <p className="text-slate-700 leading-relaxed" data-testid="eval-ai-summary">
                {evaluation.aiSummary}
              </p>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div className="rounded-lg bg-emerald-50/70 border border-emerald-200 p-2.5">
                  <div className="font-semibold text-emerald-800 mb-1">Strengths</div>
                  <ul className="list-disc list-inside space-y-0.5 text-emerald-900">
                    {evaluation.aiStrengths.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                </div>
                <div className="rounded-lg bg-amber-50/70 border border-amber-200 p-2.5">
                  <div className="font-semibold text-amber-800 mb-1">Risks / Gaps</div>
                  <ul className="list-disc list-inside space-y-0.5 text-amber-900">
                    {evaluation.aiRisks.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                </div>
              </div>
              {evaluation.openQuestions && evaluation.openQuestions.length > 0 && (
                <div
                  data-testid="eval-debrief-questions"
                  className="rounded-lg bg-indigo-50/60 border border-indigo-200 p-2.5"
                >
                  <div className="font-semibold text-indigo-900 mb-1">
                    Recommended Debrief Questions
                  </div>
                  <ul className="list-disc list-inside space-y-0.5 text-indigo-950">
                    {evaluation.openQuestions.map((q, i) => (
                      <li key={i}>{q}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>

          {/* Right: Final Decision Form */}
          <div className="lg:col-span-5">
            <form
              onSubmit={onSubmitDecision}
              className="bg-white rounded-xl border border-slate-200 p-5 space-y-4 sticky top-20"
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <h3 className="font-semibold text-sm text-slate-900">
                  Interviewer Calibration &amp; Final Decision
                </h3>
                {previewFinalScore !== null && (
                  <div className="flex items-center gap-1.5">
                    <span
                      data-testid="final-weighted-preview"
                      className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 font-mono text-xs font-semibold tabular-nums"
                    >
                      Final: {previewFinalScore.toFixed(1)} / 100
                    </span>
                    {evaluation.aiWeightedScore !== null && (
                      <span
                        data-testid="human-ai-delta-preview"
                        className="px-2 py-1 rounded-lg bg-slate-100 text-slate-700 font-mono text-[11px] font-medium tabular-nums"
                      >
                        Delta:{" "}
                        {(() => {
                          const d =
                            Math.round((previewFinalScore - evaluation.aiWeightedScore) * 10) / 10;
                          return `${d > 0 ? "+" : ""}${d.toFixed(1)}`;
                        })()}
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Hiring Decision
                </label>
                <select
                  data-testid="decision-select"
                  disabled={session.status === "DECIDED"}
                  value={decision}
                  onChange={(e) => onDecisionChange(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 disabled:opacity-50 px-3 py-2 text-xs bg-white font-medium"
                >
                  <option value="STRONG_HIRE">Strong Hire</option>
                  <option value="HIRE">Hire</option>
                  <option value="LEAN_HIRE">Lean Hire</option>
                  <option value="LEAN_NO_HIRE">Lean No Hire</option>
                  <option value="NO_HIRE">No Hire</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Interviewer Qualitative Summary
                </label>
                <textarea
                  data-testid="interviewer-summary-input"
                  disabled={session.status === "DECIDED"}
                  required
                  rows={3}
                  value={interviewerSummary}
                  onChange={(e) => onInterviewerSummaryChange(e.target.value)}
                  placeholder="Summarize engineering depth, AI verification discipline, and communication..."
                  className="w-full rounded-lg border border-slate-300 disabled:opacity-50 p-2.5 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Decision Rationale
                </label>
                <textarea
                  data-testid="decision-rationale-input"
                  disabled={session.status === "DECIDED"}
                  required
                  rows={3}
                  value={decisionRationale}
                  onChange={(e) => onDecisionRationaleChange(e.target.value)}
                  placeholder="Key evidence supporting this hiring recommendation..."
                  className="w-full rounded-lg border border-slate-300 disabled:opacity-50 p-2.5 text-xs"
                />
              </div>

              <button
                type="submit"
                data-testid="submit-decision-btn"
                disabled={submittingDecision || session.status === "DECIDED"}
                className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-medium py-2.5 text-xs transition cursor-pointer"
              >
                {session.status === "DECIDED"
                  ? "Final Decision Locked"
                  : submittingDecision
                    ? "Saving Final Decision..."
                    : "Submit Final Decision"}
              </button>

              {evaluation.decidedAt && (
                <div
                  data-testid="decision-recorded-banner"
                  className="rounded-lg bg-emerald-50 border border-emerald-200 p-3 text-xs text-emerald-800"
                >
                  Decision <strong>{evaluation.decision}</strong> recorded by{" "}
                  {evaluation.decidedBy?.name} (Human-AI Delta:{" "}
                  {evaluation.humanAiDelta !== null ? evaluation.humanAiDelta : "N/A (Manual)"}).
                </div>
              )}
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
