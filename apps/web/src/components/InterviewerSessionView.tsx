"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  History,
  MessageSquarePlus,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import { CodeEditor } from "./CodeEditor";

interface RubricDim {
  key: string;
  name: string;
  description: string;
  weight: number;
  anchors: Record<"1" | "2" | "3" | "4", string>;
}

interface SessionDetail {
  id: string;
  candidateName: string;
  candidateEmail: string;
  status: string;
  inviteToken: string;
  hasCandidateBinding: boolean;
  codingModel: { name: string; provider: string; modelId: string };
  evaluatorModel: { name: string; provider: string; modelId: string };
  problemVersion: number;
  problemSnapshot: {
    title: string;
    language: string;
    difficulty: string;
    descriptionMd: string;
  };
  rubricSnapshot: RubricDim[];
  followUpPrompts: Array<{ id: string; text: string; sentAt: string; authorName: string }>;
  remainingSec: number;
  aiTurnsUsed: number;
  aiTokensUsed: number;
  estimatedCodingCostUsd: number;
  files: Array<{ path: string; content: string; readOnly: boolean; updatedAt: string }>;
  snapshots: Array<{
    id: string;
    seq: number;
    trigger: string;
    files: Array<{ path: string; content: string; readOnly: boolean }>;
    diffSummary: { filesChanged: number; linesAdded: number; linesRemoved: number };
    createdAt: string;
  }>;
  aiMessages: Array<{
    id: string;
    seq: number;
    role: string;
    content: string;
    inputTokens: number;
    outputTokens: number;
    appliedCount: number;
    createdAt: string;
  }>;
  runs: Array<{
    id: string;
    seq: number;
    kind: string;
    status: string;
    sandboxMode: string;
    passedCount: number;
    totalCount: number;
    durationMs: number;
    stdout: string;
    stderr: string;
    createdAt: string;
  }>;
  notes: Array<{
    id: string;
    elapsedSec: number;
    rubricDimensionKey: string | null;
    content: string;
    author: { name: string };
    createdAt: string;
  }>;
  timeline: Array<{
    id: string;
    seq: number;
    type: string;
    actorRole: string;
    payload: Record<string, unknown>;
    createdAt: string;
  }>;
  evaluation: {
    id: string;
    status: string;
    errorMessage: string | null;
    deterministicMetrics: Record<string, number | boolean>;
    aiDimensionScores: Array<{
      dimensionKey: string;
      score: number;
      rationale: string;
      evidenceRefs: string[];
    }>;
    aiWeightedScore: number;
    aiSummary: string;
    aiStrengths: string[];
    aiRisks: string[];
    evaluatorCostUsd: number;
    interviewerOverrides: Array<{ dimensionKey: string; score: number; note?: string }>;
    finalWeightedScore: number | null;
    humanAiDelta: number | null;
    interviewerSummary: string | null;
    decision: string | null;
    decisionRationale: string | null;
    decidedBy: { name: string } | null;
    decidedAt: string | null;
  } | null;
}

export function InterviewerSessionView({ sessionId }: { sessionId: string }) {
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [liveConnected, setLiveConnected] = useState(false);
  const [activeTab, setActiveTab] = useState<"live" | "notes" | "evaluation">("live");

  const [selectedSnapshotIdx, setSelectedSnapshotIdx] = useState<number | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string>("");
  const [copiedLink, setCopiedLink] = useState(false);

  const [noteText, setNoteText] = useState("");
  const [noteDim, setNoteDim] = useState("");
  const [followUpText, setFollowUpText] = useState("");
  const [controlFeedback, setControlFeedback] = useState<string | null>(null);

  const [overrides, setOverrides] = useState<Record<string, { score: number; note: string }>>({});
  const [interviewerSummary, setInterviewerSummary] = useState("");
  const [decision, setDecision] = useState("HIRE");
  const [decisionRationale, setDecisionRationale] = useState("");
  const [submittingDecision, setSubmittingDecision] = useState(false);

  const fetchSession = useCallback(async () => {
    const res = await fetch(`/api/sessions/${sessionId}`);
    if (!res.ok) return;
    const data = await res.json();
    const s: SessionDetail = data.session;
    setSession(s);
    setSelectedFilePath((prev) => {
      if (prev && s.files.some((f) => f.path === prev)) return prev;
      return s.files.find((f) => !f.readOnly)?.path ?? s.files[0]?.path ?? "";
    });
    if (s.evaluation && s.evaluation.status === "COMPLETED") {
      setOverrides((prev) => {
        if (Object.keys(prev).length > 0) return prev;
        const init: Record<string, { score: number; note: string }> = {};
        for (const d of s.evaluation!.aiDimensionScores) {
          const existingOv = s.evaluation!.interviewerOverrides.find(
            (o) => o.dimensionKey === d.dimensionKey
          );
          init[d.dimensionKey] = {
            score: existingOv?.score ?? d.score,
            note: existingOv?.note ?? "",
          };
        }
        return init;
      });
      if (s.evaluation.interviewerSummary) setInterviewerSummary(s.evaluation.interviewerSummary);
      if (s.evaluation.decision) setDecision(s.evaluation.decision);
      if (s.evaluation.decisionRationale) setDecisionRationale(s.evaluation.decisionRationale);
    }
    setLoading(false);
  }, [sessionId]);

  useEffect(() => {
    void fetchSession();
  }, [fetchSession]);

  // Live SSE stream for Interviewer Console
  useEffect(() => {
    const es = new EventSource(`/api/sessions/${sessionId}/stream`);
    es.onopen = () => setLiveConnected(true);
    es.onerror = () => setLiveConnected(false);
    const onTimeline = () => {
      void fetchSession();
    };
    es.addEventListener("timeline", onTimeline);
    return () => {
      es.removeEventListener("timeline", onTimeline);
      es.close();
    };
  }, [sessionId, fetchSession]);

  const displayedFiles = useMemo(() => {
    if (!session) return [];
    if (selectedSnapshotIdx !== null && session.snapshots[selectedSnapshotIdx]) {
      return session.snapshots[selectedSnapshotIdx].files;
    }
    return session.files;
  }, [session, selectedSnapshotIdx]);

  const displayedFile = useMemo(
    () => displayedFiles.find((f) => f.path === selectedFilePath) ?? displayedFiles[0] ?? null,
    [displayedFiles, selectedFilePath]
  );

  const previewFinalScore = useMemo(() => {
    if (!session?.evaluation || session.evaluation.status !== "COMPLETED") return null;
    let sum = 0;
    let totalW = 0;
    for (const dim of session.rubricSnapshot) {
      const aiScore =
        session.evaluation.aiDimensionScores.find((d) => d.dimensionKey === dim.key)?.score ?? 2;
      const sc = overrides[dim.key]?.score ?? aiScore;
      sum += dim.weight * ((Math.min(4, Math.max(1, sc)) - 1) / 3);
      totalW += dim.weight;
    }
    return totalW > 0 ? Math.round((sum / totalW) * 1000) / 10 : 0;
  }, [session, overrides]);

  async function handleAddNote(e: React.FormEvent) {
    e.preventDefault();
    if (!noteText.trim()) return;
    const res = await fetch(`/api/sessions/${sessionId}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: noteText.trim(),
        rubricDimensionKey: noteDim || null,
      }),
    });
    if (res.ok) {
      setNoteText("");
      await fetchSession();
    }
  }

  async function handleControl(payload: Record<string, unknown>, message: string) {
    const res = await fetch(`/api/sessions/${sessionId}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      setControlFeedback(message);
      setTimeout(() => setControlFeedback(null), 3000);
      await fetchSession();
    }
  }

  async function handleSubmitDecision(e: React.FormEvent) {
    e.preventDefault();
    if (!session?.evaluation) return;
    setSubmittingDecision(true);
    try {
      const overrideList = session.rubricSnapshot.map((dim) => ({
        dimensionKey: dim.key,
        score: overrides[dim.key]?.score ?? 3,
        note: overrides[dim.key]?.note || undefined,
      }));
      const res = await fetch(`/api/sessions/${sessionId}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          overrides: overrideList,
          interviewerSummary,
          decision,
          decisionRationale,
        }),
      });
      if (res.ok) {
        setControlFeedback("Final hiring decision persisted.");
        await fetchSession();
      }
    } finally {
      setSubmittingDecision(false);
    }
  }

  if (loading || !session) {
    return <div className="py-16 text-center text-sm text-slate-500">Loading Interviewer Console...</div>;
  }

  const inviteUrl =
    typeof window !== "undefined" ? `${window.location.origin}/i/${session.inviteToken}` : `/i/${session.inviteToken}`;

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <Link
              href="/interviewer"
              className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back to Sessions
            </Link>
            <div className="flex items-center gap-3">
              <h1 className="text-xl font-semibold text-slate-900">{session.candidateName}</h1>
              <span
                data-testid="console-session-status"
                className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200"
              >
                {session.status}
              </span>
              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                <Radio className={`h-3 w-3 ${liveConnected ? "animate-pulse text-emerald-500" : "text-slate-400"}`} />
                {liveConnected ? "Live SSE Connected" : "Connecting..."}
              </span>
            </div>
            <p className="text-xs text-slate-500">
              {session.candidateEmail} • <strong>{session.problemSnapshot.title}</strong> (v{session.problemVersion},{" "}
              {session.problemSnapshot.language}) • Coding AI: {session.codingModel.name}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              data-testid="console-copy-invite"
              onClick={() => {
                void navigator.clipboard?.writeText(inviteUrl);
                setCopiedLink(true);
                setTimeout(() => setCopiedLink(false), 2000);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 px-3 py-1.5 font-medium text-slate-700 cursor-pointer"
            >
              {copiedLink ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
              Copy Candidate Link
            </button>

            <a
              href={`/api/sessions/${session.id}/export?format=md`}
              data-testid="export-md-link"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 px-3 py-1.5 font-medium text-slate-700"
            >
              <Download className="h-3.5 w-3.5" /> Export MD
            </a>
            <a
              href={`/api/sessions/${session.id}/export?format=json`}
              data-testid="export-json-link"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 px-3 py-1.5 font-medium text-slate-700"
            >
              <Download className="h-3.5 w-3.5" /> Export JSON
            </a>
          </div>
        </div>

        {/* Live Interviewer Controls */}
        <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center gap-3">
          {session.status === "ACTIVE" && (
            <button
              type="button"
              data-testid="extend-time-btn"
              onClick={() => void handleControl({ action: "EXTEND_TIME", minutes: 10 }, "Extended timer by +10 minutes.")}
              className="inline-flex items-center gap-1 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-800 px-3 py-1.5 text-xs font-medium cursor-pointer"
            >
              <Clock className="h-3.5 w-3.5" /> +10m Extend Time
            </button>
          )}

          {(session.status === "ACTIVE" || session.status === "LOBBY") && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!followUpText.trim()) return;
                void handleControl({ action: "SEND_FOLLOWUP", text: followUpText.trim() }, "Follow-up prompt delivered to candidate.");
                setFollowUpText("");
              }}
              className="flex-1 min-w-[260px] flex gap-2"
            >
              <input
                data-testid="followup-input"
                value={followUpText}
                onChange={(e) => setFollowUpText(e.target.value)}
                placeholder="Send a live Stage 2 follow-up requirement to the candidate..."
                className="flex-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs"
              />
              <button
                type="submit"
                data-testid="followup-send-btn"
                className="inline-flex items-center gap-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white px-3 py-1.5 text-xs font-medium cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" /> Send Follow-Up
              </button>
            </form>
          )}

          {(session.status === "EVALUATION_FAILED" || session.status === "REVIEWED") && (
            <button
              type="button"
              onClick={() => void handleControl({ action: "RERUN_EVALUATION" }, "Triggered evaluation re-run.")}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 px-3 py-1.5 text-xs font-medium cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Re-run Auto Evaluation
            </button>
          )}

          {controlFeedback && (
            <span className="text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-lg">
              {controlFeedback}
            </span>
          )}
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200">
        {[
          { key: "live", label: `Live Workspace & Replay (${session.snapshots.length} snapshots)` },
          { key: "notes", label: `Notes & Audit Timeline (${session.notes.length} notes)` },
          {
            key: "evaluation",
            label: session.evaluation
              ? `Evaluation & Decision (${(session.evaluation.finalWeightedScore ?? session.evaluation.aiWeightedScore).toFixed(1)}/100)`
              : "Evaluation & Decision",
          },
        ].map((t) => (
          <button
            key={t.key}
            type="button"
            data-testid={`console-tab-${t.key}`}
            onClick={() => setActiveTab(t.key as typeof activeTab)}
            className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition cursor-pointer ${
              activeTab === t.key
                ? "border-indigo-600 text-indigo-700"
                : "border-transparent text-slate-500 hover:text-slate-900"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* TAB 1: LIVE WORKSPACE & REPLAY */}
      {activeTab === "live" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Code + Replay Scrubber */}
          <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 overflow-hidden flex flex-col">
            <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <History className="h-4 w-4 text-indigo-600" />
                <span className="font-semibold text-slate-800">
                  {selectedSnapshotIdx === null
                    ? "Live Workspace"
                    : `Snapshot #${selectedSnapshotIdx + 1} (${session.snapshots[selectedSnapshotIdx]?.trigger})`}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={selectedSnapshotIdx === null ? "live" : String(selectedSnapshotIdx)}
                  onChange={(e) =>
                    setSelectedSnapshotIdx(e.target.value === "live" ? null : Number(e.target.value))
                  }
                  className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  <option value="live">Live Current Code</option>
                  {session.snapshots.map((snap, i) => (
                    <option key={snap.id} value={i}>
                      #{i + 1} [{snap.trigger}] +{snap.diffSummary.linesAdded}/-{snap.diffSummary.linesRemoved}
                    </option>
                  ))}
                </select>
                <select
                  value={displayedFile?.path || ""}
                  onChange={(e) => setSelectedFilePath(e.target.value)}
                  className="rounded border border-slate-300 bg-white px-2 py-1 text-xs font-mono"
                >
                  {displayedFiles.map((f) => (
                    <option key={f.path} value={f.path}>
                      {f.path}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="h-[460px]">
              {displayedFile && (
                <CodeEditor
                  value={displayedFile.content}
                  language={session.problemSnapshot.language}
                  readOnly
                  testId="console-code-viewer"
                />
              )}
            </div>
          </div>

          {/* Right Column: Live AI Transcript + Execution Runs */}
          <div className="lg:col-span-5 space-y-5">
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-800 flex items-center gap-1.5">
                  <Bot className="h-4 w-4 text-indigo-600" />
                  Candidate AI Chat Transcript
                </span>
                <span className="font-mono text-slate-500 tabular-nums">
                  {session.aiTurnsUsed} turns • {session.aiTokensUsed} tok
                </span>
              </div>
              <div
                data-testid="console-ai-transcript"
                className="max-h-64 overflow-y-auto p-3 space-y-2.5 text-xs"
              >
                {session.aiMessages.length === 0 ? (
                  <div className="text-slate-400 text-center py-6">No AI prompts yet.</div>
                ) : (
                  session.aiMessages.map((m) => (
                    <div
                      key={m.id}
                      className={`rounded-lg p-2.5 border ${
                        m.role === "USER"
                          ? "bg-indigo-50/70 border-indigo-200"
                          : "bg-slate-50 border-slate-200"
                      }`}
                    >
                      <div className="flex items-center justify-between text-[10px] text-slate-500 mb-1">
                        <span className="font-semibold">{m.role}</span>
                        <span>
                          {m.appliedCount > 0 && (
                            <span className="text-emerald-700 font-semibold mr-2">
                              Applied ×{m.appliedCount}
                            </span>
                          )}
                          {m.inputTokens + m.outputTokens > 0 && `${m.inputTokens + m.outputTokens} tok`}
                        </span>
                      </div>
                      <div className="whitespace-pre-wrap text-slate-800 max-h-32 overflow-y-auto">
                        {m.content}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-800 flex items-center gap-1.5">
                  <Terminal className="h-4 w-4 text-emerald-600" />
                  Test Execution History ({session.runs.length})
                </span>
              </div>
              <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 text-xs" data-testid="console-runs-list">
                {session.runs.length === 0 ? (
                  <div className="text-slate-400 text-center py-6">No test runs recorded yet.</div>
                ) : (
                  session.runs.map((r) => (
                    <div key={r.id} className="p-3 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {r.status === "PASSED" ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                        ) : (
                          <XCircle className="h-4 w-4 text-rose-600" />
                        )}
                        <div>
                          <span className="font-semibold text-slate-900">
                            {r.kind === "HIDDEN_EVAL" ? "Hidden Eval Suite" : "Visible Tests"}
                          </span>
                          <span className="ml-2 font-mono text-slate-600">
                            {r.passedCount}/{r.totalCount} passed
                          </span>
                          <div className="text-[11px] text-slate-400">
                            {r.status} • {r.durationMs}ms • {r.sandboxMode}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: NOTES & TIMELINE */}
      {activeTab === "notes" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-5 bg-white rounded-xl border border-slate-200 p-5 space-y-4">
            <h2 className="font-semibold text-sm text-slate-900 flex items-center gap-1.5">
              <MessageSquarePlus className="h-4 w-4 text-indigo-600" />
              Private Interviewer Notes
            </h2>
            <form onSubmit={handleAddNote} className="space-y-2.5">
              <select
                value={noteDim}
                onChange={(e) => setNoteDim(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs bg-white"
              >
                <option value="">General observation (no rubric tag)</option>
                {session.rubricSnapshot.map((d) => (
                  <option key={d.key} value={d.key}>
                    Tag: {d.name}
                  </option>
                ))}
              </select>
              <textarea
                data-testid="interviewer-note-input"
                rows={3}
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                placeholder="Record timestamped observation (never visible to candidate)..."
                className="w-full rounded-lg border border-slate-200 p-3 text-xs"
              />
              <button
                type="submit"
                data-testid="interviewer-note-submit"
                className="rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 text-xs font-medium cursor-pointer"
              >
                Add Timestamped Note
              </button>
            </form>

            <div className="space-y-2 pt-2" data-testid="interviewer-notes-list">
              {session.notes.map((n) => (
                <div key={n.id} className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-slate-500">
                    <span className="font-semibold text-slate-700">{n.author.name}</span>
                    <span className="font-mono">+{n.elapsedSec}s</span>
                  </div>
                  {n.rubricDimensionKey && (
                    <span className="inline-block px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-medium">
                      #{n.rubricDimensionKey}
                    </span>
                  )}
                  <p className="text-slate-800">{n.content}</p>
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 p-5 space-y-3">
            <h2 className="font-semibold text-sm text-slate-900">
              Full Session Audit Timeline ({session.timeline.length} events)
            </h2>
            <div className="max-h-[520px] overflow-y-auto divide-y divide-slate-100 text-xs">
              {[...session.timeline].reverse().map((evt) => (
                <div key={evt.id} className="py-2.5 flex items-start justify-between gap-3">
                  <div>
                    <span className="font-mono text-[11px] text-slate-400 mr-2">#{evt.seq}</span>
                    <span
                      className={`font-semibold ${
                        evt.type === "INTEGRITY_SIGNAL" ? "text-amber-700" : "text-slate-800"
                      }`}
                    >
                      {evt.type}
                    </span>
                    <span className="ml-2 text-[11px] text-slate-500">({evt.actorRole})</span>
                    <div className="text-[11px] font-mono text-slate-500 mt-0.5 break-all">
                      {JSON.stringify(evt.payload)}
                    </div>
                  </div>
                  <span className="text-[11px] text-slate-400 whitespace-nowrap">
                    {new Date(evt.createdAt).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: EVALUATION & DECISION */}
      {activeTab === "evaluation" && (
        <div className="space-y-5">
          {!session.evaluation ? (
            <div className="bg-white rounded-xl border border-slate-200 p-10 text-center space-y-2">
              <Sparkles className="h-8 w-8 text-indigo-500 mx-auto" />
              <h2 className="font-semibold text-slate-900">Automated Evaluation Pending</h2>
              <p className="text-xs text-slate-500">
                Once the candidate submits (or timer expires), hidden tests and grounded rubric evaluation run automatically.
              </p>
            </div>
          ) : session.evaluation.status === "FAILED" ? (
            <div className="bg-rose-50 rounded-xl border border-rose-200 p-6 space-y-3 text-xs text-rose-800">
              <div className="font-semibold flex items-center gap-1.5">
                <ShieldAlert className="h-4 w-4" /> Evaluation Failed
              </div>
              <p>{session.evaluation.errorMessage}</p>
              <button
                type="button"
                onClick={() => void handleControl({ action: "RERUN_EVALUATION" }, "Retrying evaluation...")}
                className="rounded-lg bg-rose-600 text-white px-3 py-1.5 font-medium cursor-pointer"
              >
                Retry Evaluation
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Left: Deterministic Signals + Grounded AI Report */}
              <div className="lg:col-span-7 space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {[
                    {
                      label: "AI Weighted Score",
                      value: `${session.evaluation.aiWeightedScore.toFixed(1)} / 100`,
                      testId: "eval-ai-score",
                    },
                    {
                      label: "Hidden Tests",
                      value: `${session.evaluation.deterministicMetrics.hiddenPassed ?? 0}/${session.evaluation.deterministicMetrics.hiddenTotal ?? 0}`,
                      testId: "eval-hidden-tests",
                    },
                    {
                      label: "Visible Tests",
                      value: `${session.evaluation.deterministicMetrics.visiblePassed ?? 0}/${session.evaluation.deterministicMetrics.visibleTotal ?? 0}`,
                      testId: "eval-visible-tests",
                    },
                    {
                      label: "AI Applies / Edits",
                      value: `${session.evaluation.deterministicMetrics.aiApplyCount ?? 0} / ${session.evaluation.deterministicMetrics.postApplyEditCount ?? 0}`,
                      testId: "eval-ai-applies",
                    },
                  ].map((kpi) => (
                    <div key={kpi.label} className="bg-white rounded-xl border border-slate-200 p-3.5">
                      <div className="text-[11px] text-slate-500">{kpi.label}</div>
                      <div
                        data-testid={kpi.testId}
                        className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5"
                      >
                        {kpi.value}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold text-slate-900">AI Grounded Evaluation Summary</h3>
                    <span className="text-[11px] text-slate-400">
                      Evaluator: {session.evaluatorModel.name}
                    </span>
                  </div>
                  <p className="text-slate-700 leading-relaxed" data-testid="eval-ai-summary">
                    {session.evaluation.aiSummary}
                  </p>
                  <div className="grid grid-cols-2 gap-3 pt-2">
                    <div className="rounded-lg bg-emerald-50/70 border border-emerald-200 p-3">
                      <div className="font-semibold text-emerald-800 mb-1">Strengths</div>
                      <ul className="list-disc list-inside space-y-1 text-emerald-900">
                        {session.evaluation.aiStrengths.map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ul>
                    </div>
                    <div className="rounded-lg bg-amber-50/70 border border-amber-200 p-3">
                      <div className="font-semibold text-amber-800 mb-1">Risks / Follow-ups</div>
                      <ul className="list-disc list-inside space-y-1 text-amber-900">
                        {session.evaluation.aiRisks.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>

                {/* Per-Dimension Grounded Scores + Interviewer Override */}
                <div className="space-y-3">
                  {session.rubricSnapshot.map((dim) => {
                    const aiDim = session.evaluation!.aiDimensionScores.find(
                      (d) => d.dimensionKey === dim.key
                    );
                    const currentVal = overrides[dim.key]?.score ?? aiDim?.score ?? 2;
                    return (
                      <div key={dim.key} className="bg-white rounded-xl border border-slate-200 p-4 space-y-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <span className="font-semibold text-slate-900">{dim.name}</span>
                            <span className="ml-2 text-slate-400">({dim.weight}%)</span>
                          </div>
                          <div className="flex items-center gap-3">
                            <span className="text-slate-500">
                              AI: <strong className="text-slate-800">{aiDim?.score ?? "-"}/4</strong>
                            </span>
                            <label className="flex items-center gap-1.5 font-medium text-indigo-700">
                              Override:
                              <select
                                data-testid={`override-score-${dim.key}`}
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
                                className="rounded border border-indigo-300 bg-indigo-50 px-2 py-0.5 text-xs font-semibold"
                              >
                                <option value={1}>1 / 4</option>
                                <option value={2}>2 / 4</option>
                                <option value={3}>3 / 4</option>
                                <option value={4}>4 / 4</option>
                              </select>
                            </label>
                          </div>
                        </div>

                        <p className="text-slate-600">{aiDim?.rationale}</p>
                        {aiDim && aiDim.evidenceRefs.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {aiDim.evidenceRefs.map((ref, idx) => (
                              <span
                                key={idx}
                                className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 font-mono text-[11px] text-slate-700"
                              >
                                {ref}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Right: Final Decision Form */}
              <div className="lg:col-span-5">
                <form
                  onSubmit={handleSubmitDecision}
                  className="bg-white rounded-xl border border-slate-200 p-5 space-y-4 sticky top-20"
                >
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold text-sm text-slate-900">
                      Interviewer Calibration &amp; Final Decision
                    </h3>
                    {previewFinalScore !== null && (
                      <span
                        data-testid="final-weighted-preview"
                        className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 font-mono text-xs font-semibold tabular-nums"
                      >
                        Final: {previewFinalScore.toFixed(1)} / 100
                      </span>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Hiring Decision
                    </label>
                    <select
                      data-testid="decision-select"
                      value={decision}
                      onChange={(e) => setDecision(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs bg-white font-medium"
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
                      required
                      rows={3}
                      value={interviewerSummary}
                      onChange={(e) => setInterviewerSummary(e.target.value)}
                      placeholder="Summarize candidate's engineering depth, AI collaboration judgment, and communication..."
                      className="w-full rounded-lg border border-slate-300 p-2.5 text-xs"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Decision Rationale
                    </label>
                    <textarea
                      data-testid="decision-rationale-input"
                      required
                      rows={3}
                      value={decisionRationale}
                      onChange={(e) => setDecisionRationale(e.target.value)}
                      placeholder="Key reasons supporting this hiring recommendation..."
                      className="w-full rounded-lg border border-slate-300 p-2.5 text-xs"
                    />
                  </div>

                  <button
                    type="submit"
                    data-testid="submit-decision-btn"
                    disabled={submittingDecision}
                    className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-medium py-2.5 text-xs transition cursor-pointer"
                  >
                    {submittingDecision
                      ? "Saving Final Decision..."
                      : session.evaluation.decision
                        ? "Update Final Decision"
                        : "Submit Final Decision"}
                  </button>

                  {session.evaluation.decidedAt && (
                    <div
                      data-testid="decision-recorded-banner"
                      className="rounded-lg bg-emerald-50 border border-emerald-200 p-3 text-xs text-emerald-800"
                    >
                      Decision <strong>{session.evaluation.decision}</strong> recorded by{" "}
                      {session.evaluation.decidedBy?.name} (Human-AI Delta:{" "}
                      {session.evaluation.humanAiDelta ?? 0}).
                    </div>
                  )}
                </form>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
