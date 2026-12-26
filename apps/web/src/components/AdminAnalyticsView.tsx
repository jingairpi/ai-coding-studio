"use client";

import { useCallback, useEffect, useState } from "react";
import { BarChart3, CheckCircle2, Cpu, RefreshCw, ShieldCheck, XCircle } from "lucide-react";

interface AnalyticsPayload {
  overview: {
    totalSessions: number;
    completedCount: number;
    completionRatePct: number;
    decidedCount: number;
    hireRatePct: number;
    avgAiScore: number;
    avgFinalScore: number;
    meanAbsHumanAiDelta: number;
    totalAiTurns: number;
    avgAiTurnsPerSession: number;
    totalAiTokens: number;
    totalCodingCostUsd: number;
    totalEvaluatorCostUsd: number;
  };
  decisionCounts: Record<string, number>;
  byProblem: Array<{
    problemId: string;
    title: string;
    language: string;
    difficulty: string;
    sessionCount: number;
    avgScore: number;
    avgHiddenPassRatePct: number | null;
    avgDurationSec: number;
  }>;
  byModel: Array<{
    modelProfileId: string;
    name: string;
    provider: string;
    sessionCount: number;
    totalTurns: number;
    totalTokens: number;
    totalCostUsd: number;
  }>;
  byInterviewer: Array<{
    interviewerId: string;
    name: string;
    sessionCount: number;
    decidedCount: number;
    decisionCounts: Record<string, number>;
    hireRatePct: number;
    avgFinalScore: number | null;
    avgHumanAiDelta: number | null;
  }>;
  runtimeCapabilities: Record<string, { available: boolean; detail: string }>;
}

export function AdminAnalyticsView() {
  const [data, setData] = useState<AnalyticsPayload | null>(null);
  const [languageFilter, setLanguageFilter] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (languageFilter) qs.set("language", languageFilter);
      const res = await fetch(`/api/admin/analytics?${qs.toString()}`);
      if (res.ok) {
        setData(await res.json());
      }
    } finally {
      setLoading(false);
    }
  }, [languageFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading || !data) {
    return <div className="py-16 text-center text-sm text-slate-500">Loading Admin Analytics...</div>;
  }

  const totalDecisions = Object.values(data.decisionCounts).reduce((a, b) => a + b, 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900 flex items-center gap-2">
            <BarChart3 className="h-6 w-6 text-indigo-600" />
            Admin Interview Analytics
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Organization-wide hiring funnel, problem calibration, AI usage &amp; token cost governance, and human-AI score alignment.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            value={languageFilter}
            onChange={(e) => setLanguageFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700"
          >
            <option value="">All Languages</option>
            <option value="python">Python</option>
            <option value="typescript">TypeScript / JS</option>
            <option value="go">Go</option>
          </select>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
        </div>
      </div>

      {/* Top KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3.5">
        {[
          { label: "Total Interviews", value: String(data.overview.totalSessions), testId: "kpi-total-sessions" },
          { label: "Completion Rate", value: `${data.overview.completionRatePct}%`, testId: "kpi-completion-rate" },
          { label: "Hire Rate", value: `${data.overview.hireRatePct}%`, testId: "kpi-hire-rate" },
          { label: "Avg Final Score", value: `${data.overview.avgFinalScore} / 100`, testId: "kpi-avg-score" },
          { label: "Human-AI |Delta|", value: `${data.overview.meanAbsHumanAiDelta} pts`, testId: "kpi-delta" },
          {
            label: "Total AI Spend",
            value: `$${(data.overview.totalCodingCostUsd + data.overview.totalEvaluatorCostUsd).toFixed(4)}`,
            testId: "kpi-total-cost",
          },
        ].map((kpi) => (
          <div key={kpi.label} className="bg-white rounded-xl border border-slate-200 p-4 shadow-2xs">
            <div className="text-[11px] font-medium text-slate-500">{kpi.label}</div>
            <div
              data-testid={kpi.testId}
              className="text-xl font-semibold text-slate-900 tabular-nums mt-1"
            >
              {kpi.value}
            </div>
          </div>
        ))}
      </div>

      {/* Decision Distribution + Sandbox Runtime Health */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 p-5 space-y-3">
          <h2 className="text-sm font-semibold text-slate-900">Hiring Decision Distribution</h2>
          <div className="space-y-2.5 text-xs">
            {(
              [
                ["STRONG_HIRE", "Strong Hire", "bg-emerald-600"],
                ["HIRE", "Hire", "bg-emerald-400"],
                ["LEAN_HIRE", "Lean Hire", "bg-sky-400"],
                ["LEAN_NO_HIRE", "Lean No Hire", "bg-amber-400"],
                ["NO_HIRE", "No Hire", "bg-rose-500"],
              ] as const
            ).map(([key, label, color]) => {
              const count = data.decisionCounts[key] ?? 0;
              const pct = totalDecisions > 0 ? Math.round((count / totalDecisions) * 100) : 0;
              return (
                <div key={key} className="space-y-1">
                  <div className="flex justify-between text-slate-700">
                    <span>{label}</span>
                    <span className="font-mono tabular-nums">
                      {count} ({pct}%)
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div className={`h-full ${color}`} style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="lg:col-span-5 bg-white rounded-xl border border-slate-200 p-5 space-y-3">
          <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-indigo-600" />
            Sandbox Runtime Capabilities
          </h2>
          <div className="space-y-2 text-xs">
            {Object.entries(data.runtimeCapabilities).map(([lang, info]) => (
              <div
                key={lang}
                className="flex items-start justify-between gap-2 rounded-lg bg-slate-50 border border-slate-200 p-3"
              >
                <div>
                  <div className="font-mono font-semibold uppercase text-slate-900">{lang}</div>
                  <div className="text-slate-500 text-[11px]">{info.detail}</div>
                </div>
                {info.available ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                ) : (
                  <XCircle className="h-4 w-4 text-amber-500 shrink-0" />
                )}
              </div>
            ))}
          </div>
          <div className="text-[11px] text-slate-500 pt-1">
            Total AI Prompts: <strong className="text-slate-800">{data.overview.totalAiTurns}</strong>{" "}
            ({data.overview.avgAiTurnsPerSession} avg/interview) • Total Tokens:{" "}
            <strong className="text-slate-800">{data.overview.totalAiTokens.toLocaleString()}</strong>
          </div>
        </div>
      </div>

      {/* Problem Calibration Table */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/80">
          <h2 className="text-sm font-semibold text-slate-900">Problem Difficulty &amp; Calibration</h2>
        </div>
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-[11px] uppercase text-slate-500">
              <th className="py-2.5 px-4">Problem</th>
              <th className="py-2.5 px-4">Language</th>
              <th className="py-2.5 px-4">Sessions</th>
              <th className="py-2.5 px-4">Avg Score</th>
              <th className="py-2.5 px-4">Hidden Test Pass %</th>
              <th className="py-2.5 px-4">Avg Duration</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.byProblem.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-8 text-center text-slate-400">
                  No interview data yet.
                </td>
              </tr>
            ) : (
              data.byProblem.map((p) => (
                <tr key={p.problemId}>
                  <td className="py-3 px-4 font-medium text-slate-900">{p.title}</td>
                  <td className="py-3 px-4 font-mono uppercase text-[11px]">{p.language}</td>
                  <td className="py-3 px-4 tabular-nums">{p.sessionCount}</td>
                  <td className="py-3 px-4 tabular-nums font-semibold">{p.avgScore} / 100</td>
                  <td className="py-3 px-4 tabular-nums">
                    {p.avgHiddenPassRatePct !== null ? `${p.avgHiddenPassRatePct}%` : "N/A"}
                  </td>
                  <td className="py-3 px-4 tabular-nums">{p.avgDurationSec}s</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Model Usage & Interviewer Calibration */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/80 flex items-center gap-1.5">
            <Cpu className="h-4 w-4 text-indigo-600" />
            <h2 className="text-sm font-semibold text-slate-900">Coding AI Model Usage &amp; Cost</h2>
          </div>
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-[11px] uppercase text-slate-500">
                <th className="py-2.5 px-4">Model Profile</th>
                <th className="py-2.5 px-4">Sessions</th>
                <th className="py-2.5 px-4">Turns</th>
                <th className="py-2.5 px-4">Tokens</th>
                <th className="py-2.5 px-4">Est. Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.byModel.map((m) => (
                <tr key={m.modelProfileId}>
                  <td className="py-3 px-4 font-medium text-slate-900">
                    {m.name} <span className="text-slate-400">({m.provider})</span>
                  </td>
                  <td className="py-3 px-4 tabular-nums">{m.sessionCount}</td>
                  <td className="py-3 px-4 tabular-nums">{m.totalTurns}</td>
                  <td className="py-3 px-4 tabular-nums">{m.totalTokens.toLocaleString()}</td>
                  <td className="py-3 px-4 tabular-nums">${m.totalCostUsd.toFixed(4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/80">
            <h2 className="text-sm font-semibold text-slate-900">Interviewer Calibration</h2>
          </div>
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-[11px] uppercase text-slate-500">
                <th className="py-2.5 px-4">Interviewer</th>
                <th className="py-2.5 px-4">Sessions</th>
                <th className="py-2.5 px-4">Decided</th>
                <th className="py-2.5 px-4">Decision Breakdown</th>
                <th className="py-2.5 px-4">Hire Rate</th>
                <th className="py-2.5 px-4">Avg Score</th>
                <th className="py-2.5 px-4">Avg Delta</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.byInterviewer.map((i) => {
                const entries = Object.entries(i.decisionCounts || {}).filter(([, count]) => count > 0);
                return (
                  <tr key={i.interviewerId}>
                    <td className="py-3 px-4 font-medium text-slate-900">{i.name}</td>
                    <td className="py-3 px-4 tabular-nums">{i.sessionCount}</td>
                    <td className="py-3 px-4 tabular-nums">{i.decidedCount}</td>
                    <td className="py-3 px-4">
                      {entries.length === 0 ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {entries.map(([dec, cnt]) => (
                            <span
                              key={dec}
                              className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-medium tabular-nums"
                            >
                              {dec.replace(/_/g, " ")}: {cnt}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 tabular-nums">{i.hireRatePct}%</td>
                    <td className="py-3 px-4 tabular-nums">
                      {i.avgFinalScore !== null ? `${i.avgFinalScore} / 100` : "—"}
                    </td>
                    <td className="py-3 px-4 tabular-nums">
                      {i.avgHumanAiDelta !== null
                        ? `${i.avgHumanAiDelta > 0 ? "+" : ""}${i.avgHumanAiDelta}`
                        : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
