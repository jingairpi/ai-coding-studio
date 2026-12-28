"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";

interface SessionSummary {
  id: string;
  candidateName: string;
  candidateEmail: string;
  status: string;
  problem: { id: string; title: string; language: string; difficulty: string };
  interviewer: { id: string; name: string };
  codingModel: { id: string; name: string; modelId: string };
  aiTurnsUsed: number;
  aiTokensUsed: number;
  estimatedCodingCostUsd: number;
  inviteToken: string | null;
  evaluation: {
    status: string;
    aiWeightedScore: number | null;
    finalWeightedScore: number | null;
    decision: string | null;
  } | null;
  createdAt: string;
}

interface ProblemOption {
  id: string;
  title: string;
  language: string;
  difficulty: string;
  defaultDurationMin: number;
  defaultCodingModelId: string | null;
}

interface ModelOption {
  id: string;
  name: string;
  provider: string;
  modelId: string;
  roleScope: string;
  hasApiKey?: boolean;
  enabled: boolean;
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case "ACTIVE":
      return "bg-amber-100 text-amber-800 border-amber-200";
    case "REVIEWED":
      return "bg-indigo-100 text-indigo-800 border-indigo-200";
    case "DECIDED":
      return "bg-emerald-100 text-emerald-800 border-emerald-200";
    case "EVALUATING":
      return "bg-sky-100 text-sky-800 border-sky-200";
    case "EVALUATION_FAILED":
      return "bg-rose-100 text-rose-800 border-rose-200";
    default:
      return "bg-slate-100 text-slate-700 border-slate-200";
  }
}

export function InterviewerDashboard() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [problems, setProblems] = useState<ProblemOption[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [candidateName, setCandidateName] = useState("");
  const [candidateEmail, setCandidateEmail] = useState("");
  const [problemId, setProblemId] = useState("");
  const [codingModelId, setCodingModelId] = useState("");
  const [evaluatorModelId, setEvaluatorModelId] = useState("");
  const [durationMin, setDurationMin] = useState(45);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (statusFilter) qs.set("status", statusFilter);
      if (search.trim()) qs.set("q", search.trim());

      const [sessRes, probRes, modRes] = await Promise.all([
        fetch(`/api/sessions?${qs.toString()}`, { signal }),
        fetch("/api/admin/problems", { signal }),
        fetch("/api/admin/models", { signal }),
      ]);
      if (signal?.aborted) return;
      if (sessRes.ok) {
        const d = await sessRes.json();
        setSessions(d.sessions || []);
      }
      let loadedProblems: ProblemOption[] = [];
      if (probRes.ok) {
        const d = await probRes.json();
        loadedProblems = d.problems || [];
        setProblems(loadedProblems);
        if (loadedProblems.length > 0) {
          setProblemId((prev) => {
            if (prev) return prev;
            setDurationMin(loadedProblems[0].defaultDurationMin);
            return loadedProblems[0].id;
          });
        }
      }
      if (modRes.ok) {
        const d = await modRes.json();
        const enabled = (d.models || []).filter((m: ModelOption) => m.enabled);
        setModels(enabled);
        const codingEligible = enabled.filter(
          (m: ModelOption) => m.roleScope === "CODING" || m.roleScope === "BOTH"
        );
        const evalEligible = enabled.filter(
          (m: ModelOption) => m.roleScope === "EVALUATOR" || m.roleScope === "BOTH"
        );
        if (codingEligible.length > 0) {
          const preferredCoding = loadedProblems[0]?.defaultCodingModelId
            ? codingEligible.find((m: ModelOption) => m.id === loadedProblems[0].defaultCodingModelId)
            : undefined;
          setCodingModelId((prev) => prev || preferredCoding?.id || codingEligible[0].id);
        }
        if (evalEligible.length > 0) {
          const preferredEval =
            evalEligible.find((m: ModelOption) => m.provider !== "MOCK" && m.hasApiKey) ??
            evalEligible.find((m: ModelOption) => m.provider === "MOCK") ??
            evalEligible[0];
          setEvaluatorModelId((prev) => prev || preferredEval.id);
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [statusFilter, search]);

  useEffect(() => {
    const ctrl = new AbortController();
    if (!search.trim()) {
      void loadData(ctrl.signal);
      return () => ctrl.abort();
    }
    const timer = setTimeout(() => void loadData(ctrl.signal), 120);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [loadData, search]);

  async function handleCreateSession(e: React.FormEvent) {
    e.preventDefault();
    setCreateError(null);
    setCreating(true);
    try {
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          candidateName,
          candidateEmail,
          problemId,
          codingModelId: codingModelId || undefined,
          evaluatorModelId: evaluatorModelId || undefined,
          durationMin,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setCreateError(data.error || "Failed to create session");
        return;
      }
      setShowCreate(false);
      setCandidateName("");
      setCandidateEmail("");
      await loadData();
    } finally {
      setCreating(false);
    }
  }

  function copyInviteLink(id: string, token: string) {
    const url = `${window.location.origin}/i/${token}`;
    void navigator.clipboard?.writeText(url);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">Interviewer Console</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Track live AI coding interviews, replay candidate artifacts, calibrate rubric scores, and record final decisions.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
          <button
            type="button"
            data-testid="open-create-session-modal"
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 text-xs font-medium shadow-sm transition cursor-pointer"
          >
            <Plus className="h-4 w-4" /> New Interview Session
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-3 bg-white p-3 rounded-xl border border-slate-200">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="h-4 w-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search candidate name, email, or problem..."
            className="w-full rounded-lg border border-slate-200 pl-9 pr-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-lg border border-slate-200 px-3 py-2 text-xs bg-white text-slate-700"
        >
          <option value="">All Statuses</option>
          <option value="SCHEDULED">Scheduled</option>
          <option value="LOBBY">Lobby</option>
          <option value="ACTIVE">Active (Live)</option>
          <option value="SUBMITTED">Submitted</option>
          <option value="TIMED_OUT">Timed Out</option>
          <option value="EVALUATING">Evaluating</option>
          <option value="EVALUATION_FAILED">Evaluation Failed</option>
          <option value="REVIEWED">Reviewed (Pending Decision)</option>
          <option value="DECIDED">Decided</option>
        </select>
      </div>

      {/* Sessions Table */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden shadow-xs">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              <th className="py-3 px-4">Candidate</th>
              <th className="py-3 px-4">Problem &amp; Model</th>
              <th className="py-3 px-4">Status</th>
              <th className="py-3 px-4">AI Usage</th>
              <th className="py-3 px-4">Score / Decision</th>
              <th className="py-3 px-4 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs">
            {loading ? (
              <tr>
                <td colSpan={6} className="py-10 text-center text-slate-400">
                  Loading interview sessions...
                </td>
              </tr>
            ) : sessions.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-12 text-center text-slate-500">
                  No interview sessions yet. Click <strong>New Interview Session</strong> to create your first invite link.
                </td>
              </tr>
            ) : (
              sessions.map((s) => (
                <tr key={s.id} className="hover:bg-slate-50/70 transition" data-testid={`session-row-${s.id}`}>
                  <td className="py-3.5 px-4">
                    <div className="font-semibold text-slate-900">{s.candidateName}</div>
                    <div className="text-slate-500">{s.candidateEmail}</div>
                  </td>
                  <td className="py-3.5 px-4">
                    <div className="font-medium text-slate-800">{s.problem.title}</div>
                    <div className="text-slate-500 flex items-center gap-1.5 mt-0.5">
                      <span className="font-mono uppercase text-[10px] bg-slate-100 px-1.5 py-0.5 rounded">
                        {s.problem.language}
                      </span>
                      <span>• {s.codingModel.name}</span>
                    </div>
                  </td>
                  <td className="py-3.5 px-4">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[11px] font-medium ${statusBadgeClass(s.status)}`}
                    >
                      {s.status}
                    </span>
                  </td>
                  <td className="py-3.5 px-4 tabular-nums text-slate-600">
                    <div>{s.aiTurnsUsed} turns</div>
                    <div className="text-[11px] text-slate-400">
                      {s.aiTokensUsed.toLocaleString()} tok (${s.estimatedCodingCostUsd.toFixed(4)})
                    </div>
                  </td>
                  <td className="py-3.5 px-4 tabular-nums">
                    {s.evaluation ? (
                      <div>
                        <div className="font-semibold text-slate-900">
                          {(s.evaluation.finalWeightedScore ?? s.evaluation.aiWeightedScore) !== null
                            ? `${(s.evaluation.finalWeightedScore ?? s.evaluation.aiWeightedScore)!.toFixed(1)} / 100`
                            : "Manual review"}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {s.evaluation.decision || "Pending human decision"}
                        </div>
                      </div>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="py-3.5 px-4 text-right space-x-2 whitespace-nowrap">
                    {s.inviteToken && (
                      <button
                        type="button"
                        data-testid={`copy-invite-${s.id}`}
                        onClick={() => copyInviteLink(s.id, s.inviteToken!)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 hover:bg-slate-100 px-2.5 py-1.5 text-slate-700 font-medium cursor-pointer"
                      >
                        {copiedId === s.id ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                        {copiedId === s.id ? "Copied" : "Copy Link"}
                      </button>
                    )}
                    <Link
                      href={`/interviewer/sessions/${s.id}`}
                      data-testid={`open-console-${s.id}`}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white px-3 py-1.5 font-medium transition"
                    >
                      Open Console
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Create Session Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-lg w-full shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-indigo-600" />
                <h2 className="font-semibold text-slate-900">Create AI Coding Interview</h2>
              </div>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleCreateSession} className="p-6 space-y-4 text-sm">
              {createError && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700">
                  {createError}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Candidate Name
                  </label>
                  <input
                    data-testid="create-candidate-name"
                    required
                    value={candidateName}
                    onChange={(e) => setCandidateName(e.target.value)}
                    placeholder="Ada Lovelace"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Candidate Email
                  </label>
                  <input
                    data-testid="create-candidate-email"
                    type="email"
                    required
                    value={candidateEmail}
                    onChange={(e) => setCandidateEmail(e.target.value)}
                    placeholder="ada@example.com"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Coding Problem (Freezes Rubric &amp; Tests Snapshot)
                </label>
                <select
                  data-testid="create-problem-select"
                  value={problemId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setProblemId(nextId);
                    const matched = problems.find((p) => p.id === nextId);
                    if (matched) {
                      setDurationMin(matched.defaultDurationMin);
                      if (matched.defaultCodingModelId) {
                        const eligible = models.find(
                          (m) =>
                            m.id === matched.defaultCodingModelId &&
                            m.enabled &&
                            (m.roleScope === "CODING" || m.roleScope === "BOTH")
                        );
                        if (eligible) setCodingModelId(eligible.id);
                      }
                    }
                  }}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs bg-white"
                >
                  {problems.map((p) => (
                    <option key={p.id} value={p.id}>
                      [{p.language.toUpperCase()}] {p.title} ({p.difficulty})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Coding AI Model
                  </label>
                  <select
                    data-testid="create-coding-model-select"
                    value={codingModelId}
                    onChange={(e) => setCodingModelId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs bg-white"
                  >
                    {models
                      .filter((m) => m.roleScope === "CODING" || m.roleScope === "BOTH")
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} ({m.provider})
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Evaluator AI Model
                  </label>
                  <select
                    data-testid="create-evaluator-model-select"
                    value={evaluatorModelId}
                    onChange={(e) => setEvaluatorModelId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs bg-white"
                  >
                    {models
                      .filter((m) => m.roleScope === "EVALUATOR" || m.roleScope === "BOTH")
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} ({m.provider})
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Duration (minutes)
                </label>
                <input
                  type="number"
                  min={5}
                  max={180}
                  value={durationMin}
                  onChange={(e) => setDurationMin(Number(e.target.value))}
                  className="w-32 rounded-lg border border-slate-300 px-3 py-2 text-xs"
                />
              </div>

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  data-testid="confirm-create-session-btn"
                  disabled={creating || !problemId}
                  className="rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white px-4 py-2 text-xs font-medium cursor-pointer"
                >
                  {creating ? "Creating..." : "Create & Generate Invite Link"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
