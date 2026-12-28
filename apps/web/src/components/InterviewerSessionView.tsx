"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Eye,
  History,
  Lock,
  MessageSquarePlus,
  Play,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Unlock,
  XCircle,
} from "lucide-react";
import { CodeEditor } from "./CodeEditor";
import { CommandPalette, type PaletteAction } from "./CommandPalette";

interface RubricDim {
  key: string;
  name: string;
  description: string;
  weight: number;
  anchors: Record<"1" | "2" | "3" | "4", string>;
}

interface HiddenPhaseItem {
  id: string;
  title: string;
  files: Array<{ path: string; content: string; readOnly: boolean }>;
}

interface SessionDetail {
  id: string;
  candidateName: string;
  candidateEmail: string;
  status: string;
  evaluationEpoch: number;
  inviteToken: string | null;
  hasCandidateBinding: boolean;
  candidateOnline: boolean;
  candidateActiveFile: string | null;
  endedByInterviewer: boolean;
  codingModel: { name: string; provider: string; modelId: string };
  evaluatorModel: { name: string; provider: string; modelId: string };
  problemVersion: number;
  problemSnapshot: {
    title: string;
    language: string;
    difficulty: string;
    descriptionMd: string;
    hiddenPhases?: HiddenPhaseItem[];
  };
  revealedPhaseIds: string[];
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
    planMode?: boolean;
    inputTokens: number;
    outputTokens: number;
    appliedCount: number;
    hunksKept?: number;
    hunksUndone?: number;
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
    testNameFilter?: string | null;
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
    evaluationEpoch?: number;
    status: string;
    errorMessage: string | null;
    deterministicMetrics: Record<string, number | boolean | string>;
    aiDimensionScores: Array<{
      dimensionKey: string;
      score: number;
      rationale: string;
      evidenceRefs: string[];
      insufficientEvidence?: boolean;
    }>;
    aiWeightedScore: number | null;
    aiSummary: string;
    aiStrengths: string[];
    aiRisks: string[];
    openQuestions?: string[];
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
  const [followCandidate, setFollowCandidate] = useState(false);

  const [selectedSnapshotIdx, setSelectedSnapshotIdx] = useState<number | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string>("");
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
  const [highlightedChatId, setHighlightedChatId] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const handleJumpToEvidence = useCallback(
    (ref: string) => {
      if (!session) return;
      const trimmed = ref.trim();
      const fileMatch = /^file:([^:]+)(?::L(\d+)(?:-L?\d+)?)?$/.exec(trimmed);
      if (fileMatch) {
        const targetPath = fileMatch[1];
        const lineNum = fileMatch[2] ? Number(fileMatch[2]) : 1;
        // Prefer the frozen SUBMIT snapshot so line numbers match exact evaluated submission
        let submitIdx = -1;
        for (let idx = session.snapshots.length - 1; idx >= 0; idx--) {
          if (session.snapshots[idx].trigger === "SUBMIT") {
            submitIdx = idx;
            break;
          }
        }
        setFollowCandidate(false);
        setSelectedSnapshotIdx(submitIdx >= 0 ? submitIdx : null);
        setSelectedFilePath(targetPath);
        setHighlightedLine(lineNum);
        setHighlightedRunId(null);
        setHighlightedChatId(null);
        setActiveTab("live");
        setControlFeedbackIsError(false);
        setControlFeedback(`Jumped to evidence ${trimmed}`);
        setTimeout(() => setControlFeedback(null), 3500);
        return;
      }

      const runMatch = /^run:(.+)$/.exec(trimmed);
      if (runMatch) {
        const key = runMatch[1];
        const matchedRun = session.runs.find(
          (r) => r.id === key || `#${r.seq}` === key || String(r.seq) === key
        );
        if (matchedRun) {
          setHighlightedRunId(matchedRun.id);
          setHighlightedChatId(null);
          setHighlightedLine(null);
          setActiveTab("live");
          setControlFeedbackIsError(false);
          setControlFeedback(`Jumped to evidence ${trimmed}`);
          setTimeout(() => {
            document
              .getElementById(`console-run-${matchedRun.id}`)
              ?.scrollIntoView({ behavior: "smooth", block: "center" });
          }, 80);
          setTimeout(() => setControlFeedback(null), 3500);
        }
        return;
      }

      const chatMatch = /^chat:(.+)$/.exec(trimmed);
      if (chatMatch) {
        const key = chatMatch[1];
        const matchedChat = session.aiMessages.find(
          (m) => m.id === key || `#${m.seq}` === key || String(m.seq) === key
        );
        if (matchedChat) {
          setHighlightedChatId(matchedChat.id);
          setHighlightedRunId(null);
          setHighlightedLine(null);
          setActiveTab("live");
          setControlFeedbackIsError(false);
          setControlFeedback(`Jumped to evidence ${trimmed}`);
          setTimeout(() => {
            document
              .getElementById(`console-chat-${matchedChat.id}`)
              ?.scrollIntoView({ behavior: "smooth", block: "center" });
          }, 80);
          setTimeout(() => setControlFeedback(null), 3500);
        }
      }
    },
    [session]
  );

  const [noteText, setNoteText] = useState("");
  const [noteDim, setNoteDim] = useState("");
  const [followUpText, setFollowUpText] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [liveRemainingSec, setLiveRemainingSec] = useState<number>(0);
  const deadlineMsRef = useRef<number | null>(null);
  const [controlFeedback, setControlFeedback] = useState<string | null>(null);
  const [controlFeedbackIsError, setControlFeedbackIsError] = useState(false);

  const [overrides, setOverrides] = useState<Record<string, { score?: number; note: string }>>({});
  const lastEvalKeyRef = useRef<string | null>(null);
  const fetchSeqRef = useRef(0);
  const lastAppliedSeqRef = useRef(0);
  const [interviewerSummary, setInterviewerSummary] = useState("");
  const [decision, setDecision] = useState("HIRE");
  const [decisionRationale, setDecisionRationale] = useState("");
  const [submittingDecision, setSubmittingDecision] = useState(false);

  const fetchSession = useCallback(async () => {
    const reqId = ++fetchSeqRef.current;
    try {
      const res = await fetch(`/api/sessions/${sessionId}`);
      if (reqId < lastAppliedSeqRef.current) return;
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        if (reqId < lastAppliedSeqRef.current) return;
        setLoadError(errBody.error || `Unable to load interview session (HTTP ${res.status}).`);
        setLoading(false);
        return;
      }
      const data = await res.json();
      if (reqId < lastAppliedSeqRef.current) return;
      lastAppliedSeqRef.current = reqId;
      const s: SessionDetail = data.session;
      setLoadError(null);
      setSession(s);
      deadlineMsRef.current = s.status === "ACTIVE" ? Date.now() + s.remainingSec * 1000 : null;
      setLiveRemainingSec(s.remainingSec);
      setSelectedFilePath((prev) => {
        if (prev && s.files.some((f) => f.path === prev)) return prev;
        return s.files.find((f) => !f.readOnly)?.path ?? s.files[0]?.path ?? "";
      });
      if (!s.evaluation) {
        lastEvalKeyRef.current = null;
        setOverrides({});
        setInterviewerSummary("");
        setDecision("HIRE");
        setDecisionRationale("");
      } else {
        const evalKey = `${s.evaluation.id}:${s.evaluation.evaluationEpoch ?? 0}:${s.evaluation.status}:${s.evaluation.decidedAt ?? ""}`;
        if (lastEvalKeyRef.current !== evalKey) {
          lastEvalKeyRef.current = evalKey;
          const init: Record<string, { score?: number; note: string }> = {};
          for (const ov of s.evaluation.interviewerOverrides) {
            init[ov.dimensionKey] = { score: ov.score, note: ov.note ?? "" };
          }
          setOverrides(init);
          setInterviewerSummary(s.evaluation.interviewerSummary ?? "");
          setDecision(s.evaluation.decision ?? "HIRE");
          setDecisionRationale(s.evaluation.decisionRationale ?? "");
        }
      }
      setLoading(false);
    } catch {
      if (reqId < lastAppliedSeqRef.current) return;
      setLoadError("Network error while loading interview session.");
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (session?.status !== "ACTIVE") return;
    const syncRemaining = () => {
      if (deadlineMsRef.current === null) return;
      setLiveRemainingSec(Math.max(0, Math.ceil((deadlineMsRef.current - Date.now()) / 1000)));
    };
    const t = setInterval(syncRemaining, 1000);
    const onVisibility = () => {
      if (!document.hidden) {
        syncRemaining();
        void fetchSession();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [session?.status, fetchSession]);

  useEffect(() => {
    void fetchSession();
  }, [fetchSession]);

  // Follow Candidate active file automatically when Follow switch is ON
  useEffect(() => {
    if (
      followCandidate &&
      selectedSnapshotIdx === null &&
      session?.candidateActiveFile &&
      session.files.some((f) => f.path === session.candidateActiveFile)
    ) {
      setHighlightedLine(null);
      setSelectedFilePath(session.candidateActiveFile);
    }
  }, [followCandidate, selectedSnapshotIdx, session?.candidateActiveFile, session?.files]);

  // Live SSE stream for Interviewer Console (debounced to coalesce rapid event bursts)
  useEffect(() => {
    const es = new EventSource(`/api/sessions/${sessionId}/stream`);
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let hasConnectedOnce = false;
    es.onopen = () => {
      setLiveConnected(true);
      if (hasConnectedOnce) {
        void fetchSession();
      }
      hasConnectedOnce = true;
    };
    es.onerror = () => setLiveConnected(false);
    const onTimeline = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void fetchSession();
      }, 350);
    };
    es.addEventListener("timeline", onTimeline);
    es.addEventListener("presence", onTimeline);
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      es.removeEventListener("timeline", onTimeline);
      es.removeEventListener("presence", onTimeline);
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

  const latestAiError = useMemo(() => {
    if (!session) return null;
    const errEvt = [...session.timeline].reverse().find((e) => e.type === "AI_ERROR");
    return errEvt ? (errEvt.payload as { modelName?: string; diagnostic?: string }) : null;
  }, [session]);

  const applicableRubric = useMemo(() => {
    if (!session) return [];
    const revealed = new Set(session.revealedPhaseIds ?? []);
    return session.rubricSnapshot.filter((d) => {
      const pid = (d as { phaseId?: string }).phaseId;
      return !pid || revealed.has(pid);
    });
  }, [session]);

  const previewFinalScore = useMemo(() => {
    if (!session?.evaluation) return null;
    let sum = 0;
    let totalW = 0;
    for (const dim of applicableRubric) {
      const aiDim = session.evaluation.aiDimensionScores.find((d) => d.dimensionKey === dim.key);
      const fallbackScore = aiDim && !aiDim.insufficientEvidence ? aiDim.score : null;
      const sc = overrides[dim.key]?.score ?? fallbackScore;
      if (sc === null) return null;
      sum += dim.weight * ((Math.min(4, Math.max(1, sc)) - 1) / 3);
      totalW += dim.weight;
    }
    return totalW > 0 ? Math.round((sum / totalW) * 1000) / 10 : 0;
  }, [session, overrides, applicableRubric]);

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

  async function handleControl(payload: Record<string, unknown>, message: string): Promise<boolean> {
    const res = await fetch(`/api/sessions/${sessionId}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      const skipped =
        Array.isArray(data.skippedFiles) && data.skippedFiles.length > 0
          ? ` (preserved candidate edits: ${data.skippedFiles.join(", ")})`
          : "";
      setControlFeedbackIsError(false);
      setControlFeedback(`${message}${skipped}`);
      setTimeout(() => setControlFeedback(null), 4500);
      await fetchSession();
      return true;
    }
    setControlFeedbackIsError(true);
    setControlFeedback(`Action failed: ${data.error || `HTTP ${res.status}`}`);
    setTimeout(() => setControlFeedback(null), 5000);
    return false;
  }

  async function handleSubmitDecision(e: React.FormEvent) {
    e.preventDefault();
    if (!session || (!session.evaluation && session.status !== "EVALUATION_FAILED")) return;
    const aiScores = session.evaluation?.aiDimensionScores ?? [];
    const missingDims = applicableRubric.filter((dim) => {
      const aiDim = aiScores.find((d) => d.dimensionKey === dim.key);
      const hasGroundedAi = Boolean(aiDim && !aiDim.insufficientEvidence);
      return !hasGroundedAi && overrides[dim.key]?.score === undefined;
    });
    if (missingDims.length > 0) {
      setControlFeedbackIsError(true);
      setControlFeedback(
        `Please assign a manual score for: ${missingDims.map((d) => d.name).join(", ")}`
      );
      return;
    }
    setSubmittingDecision(true);
    try {
      const overrideList = applicableRubric
        .filter((dim) => overrides[dim.key]?.score !== undefined)
        .map((dim) => ({
          dimensionKey: dim.key,
          score: overrides[dim.key].score!,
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
          expectedEvaluationEpoch:
            session.evaluation?.evaluationEpoch ?? session.evaluationEpoch,
        }),
      });
      if (res.ok) {
        setControlFeedbackIsError(false);
        setControlFeedback("Final hiring decision persisted.");
        await fetchSession();
      } else {
        const errBody = await res.json().catch(() => ({}));
        setControlFeedbackIsError(true);
        setControlFeedback(errBody.error || "Failed to persist final decision.");
      }
    } finally {
      setSubmittingDecision(false);
    }
  }

  if (loadError && !session) {
    return (
      <div className="py-16 max-w-md mx-auto text-center space-y-3">
        <ShieldAlert className="h-8 w-8 text-rose-500 mx-auto" />
        <p className="text-sm font-medium text-slate-900" data-testid="console-load-error">
          {loadError}
        </p>
        <Link href="/interviewer" className="text-xs text-indigo-600 hover:underline">
          Back to Interviewer Sessions
        </Link>
      </div>
    );
  }

  if (loading || !session) {
    return <div className="py-16 text-center text-sm text-slate-500">Loading Interviewer Console...</div>;
  }

  const inviteUrl = session.inviteToken
    ? typeof window !== "undefined"
      ? `${window.location.origin}/i/${session.inviteToken}`
      : `/i/${session.inviteToken}`
    : null;

  const hiddenPhases = session.problemSnapshot.hiddenPhases ?? [];

  const consolePaletteActions: PaletteAction[] = [
    {
      id: "tab-live",
      group: "View",
      label: "Open Live Workspace & Replay",
      onSelect: () => setActiveTab("live"),
    },
    {
      id: "tab-notes",
      group: "View",
      label: "Open Private Notes & Audit Timeline",
      onSelect: () => setActiveTab("notes"),
    },
    {
      id: "tab-eval",
      group: "View",
      label: "Open Evaluation & Final Decision",
      onSelect: () => setActiveTab("evaluation"),
    },
    {
      id: "toggle-follow",
      group: "Live",
      label: followCandidate ? "Turn Follow Candidate OFF" : "Turn Follow Candidate ON",
      onSelect: () => setFollowCandidate((f) => !f),
    },
    ...(inviteUrl
      ? [
          {
            id: "copy-link",
            group: "Session",
            label: "Copy Candidate Invite Link",
            onSelect: () => {
              void navigator.clipboard?.writeText(inviteUrl);
              setCopiedLink(true);
              setTimeout(() => setCopiedLink(false), 2000);
            },
          },
        ]
      : []),
    ...hiddenPhases
      .filter((ph) => !session.revealedPhaseIds.includes(ph.id))
      .map((ph) => ({
        id: `reveal-${ph.id}`,
        group: "Phase",
        label: `Reveal ${ph.title}`,
        onSelect: () =>
          void handleControl(
            { action: "REVEAL_PHASE", phaseId: ph.id },
            `Revealed ${ph.title} to candidate workspace.`
          ),
      })),
  ];

  return (
    <div className="space-y-4">
      {/* Header Bar */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <Link
              href="/interviewer"
              className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back to Sessions
            </Link>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-xl font-semibold text-slate-900">{session.candidateName}</h1>
              <span
                data-testid="console-session-status"
                className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200"
              >
                {session.status}
              </span>
              <span
                data-testid="candidate-presence-badge"
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                  session.candidateOnline
                    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                    : "bg-slate-100 text-slate-500 border-slate-200"
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    session.candidateOnline ? "bg-emerald-500 animate-pulse" : "bg-slate-400"
                  }`}
                />
                {session.candidateOnline ? "Candidate Online" : "Candidate Offline"}
              </span>
              <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                <Radio className={`h-3 w-3 ${liveConnected ? "text-emerald-500" : "text-slate-400"}`} />
                {liveConnected ? "SSE Live" : "Connecting..."}
              </span>
              {session.status === "ACTIVE" && (
                <span
                  data-testid="console-timer"
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold border tabular-nums ${
                    liveRemainingSec <= 300
                      ? "bg-rose-50 text-rose-700 border-rose-200"
                      : "bg-slate-50 text-slate-700 border-slate-200"
                  }`}
                >
                  <Clock className="h-3 w-3" />
                  {String(Math.floor(liveRemainingSec / 60)).padStart(2, "0")}:
                  {String(liveRemainingSec % 60).padStart(2, "0")}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">
              {session.candidateEmail} • <strong>{session.problemSnapshot.title}</strong> (v{session.problemVersion},{" "}
              {session.problemSnapshot.language}) • Coding AI: {session.codingModel.name}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <CommandPalette actions={consolePaletteActions} />
            <button
              type="button"
              data-testid="follow-candidate-toggle"
              onClick={() => setFollowCandidate((f) => !f)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-medium transition cursor-pointer ${
                followCandidate
                  ? "bg-indigo-600 border-indigo-600 text-white"
                  : "border-slate-200 hover:bg-slate-50 text-slate-700"
              }`}
            >
              <Eye className="h-3.5 w-3.5" />
              {followCandidate ? "Following Candidate" : "Follow Candidate"}
            </button>

            <button
              type="button"
              data-testid="console-copy-invite"
              disabled={!inviteUrl}
              title={!inviteUrl ? "Invite link unavailable" : undefined}
              onClick={() => {
                if (!inviteUrl) return;
                void navigator.clipboard?.writeText(inviteUrl);
                setCopiedLink(true);
                setTimeout(() => setCopiedLink(false), 2000);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed px-3 py-1.5 font-medium text-slate-700 cursor-pointer"
            >
              {copiedLink ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
              Copy Link
            </button>

            <a
              href={`/api/sessions/${session.id}/export?format=html`}
              data-testid="export-html-link"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 px-2.5 py-1.5 font-medium text-slate-700"
            >
              <Download className="h-3.5 w-3.5" /> HTML
            </a>
            <a
              href={`/api/sessions/${session.id}/export?format=md`}
              data-testid="export-md-link"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 px-2.5 py-1.5 font-medium text-slate-700"
            >
              <Download className="h-3.5 w-3.5" /> MD
            </a>
            <a
              href={`/api/sessions/${session.id}/export?format=json`}
              data-testid="export-json-link"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 px-2.5 py-1.5 font-medium text-slate-700"
            >
              <Download className="h-3.5 w-3.5" /> JSON
            </a>
          </div>
        </div>

        {/* Stale-data refresh warning banner */}
        {loadError && (
          <div
            data-testid="console-stale-warning"
            className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900 flex items-center justify-between gap-2"
          >
            <span className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
              <span>
                <strong>Live refresh failed:</strong> {loadError} Showing last loaded snapshot.
              </span>
            </span>
            <button
              type="button"
              onClick={() => void fetchSession()}
              className="rounded border border-amber-300 bg-white hover:bg-amber-100 px-2.5 py-1 text-[11px] font-medium text-amber-900 cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        {/* Role-Separated AI Diagnostic Alert (Interviewer Only) */}
        {latestAiError && (
          <div
            data-testid="interviewer-ai-diagnostic"
            className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-800 flex items-center gap-2"
          >
            <ShieldAlert className="h-4 w-4 shrink-0 text-rose-600" />
            <span>
              <strong>AI Provider Diagnostic (Interviewer Only):</strong> {latestAiError.modelName} —{" "}
              {latestAiError.diagnostic}
            </span>
          </div>
        )}

        {/* Live Interviewer Controls + Hidden Phase Reveal + End/Resume */}
        <div className="pt-2.5 border-t border-slate-100 flex flex-wrap items-center gap-2.5">
          {session.status === "ACTIVE" && (
            <>
              <button
                type="button"
                data-testid="extend-time-btn"
                onClick={() =>
                  void handleControl({ action: "EXTEND_TIME", minutes: 10 }, "Extended timer by +10 minutes.")
                }
                className="inline-flex items-center gap-1 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-800 px-2.5 py-1.5 text-xs font-medium cursor-pointer"
              >
                <Clock className="h-3.5 w-3.5" /> +10m
              </button>

              <button
                type="button"
                data-testid="end-interview-btn"
                onClick={() =>
                  void handleControl({ action: "END_INTERVIEW" }, "Interview ended and submitted for evaluation.")
                }
                className="inline-flex items-center gap-1 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 px-2.5 py-1.5 text-xs font-medium cursor-pointer"
              >
                <Square className="h-3 w-3" /> End Interview
              </button>
            </>
          )}

          {session.status !== "DECIDED" && (
            <button
              type="button"
              data-testid="reset-binding-btn"
              onClick={() =>
                void handleControl(
                  { action: "RESET_CANDIDATE_BINDING" },
                  "Candidate browser binding reset. Share the invite link for the new device."
                )
              }
              className="inline-flex items-center gap-1 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-800 px-2.5 py-1.5 text-xs font-medium cursor-pointer"
            >
              Reset Binding
            </button>
          )}

          {(session.status === "SUBMITTED" ||
            session.status === "TIMED_OUT" ||
            session.status === "EVALUATING" ||
            session.status === "REVIEWED" ||
            session.status === "EVALUATION_FAILED") && (
            <button
              type="button"
              data-testid="resume-interview-btn"
              onClick={() =>
                void handleControl(
                  { action: "RESUME_INTERVIEW", extraMinutes: 10 },
                  "Interview resumed (+10m granted)."
                )
              }
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 px-2.5 py-1.5 text-xs font-medium cursor-pointer"
            >
              <Play className="h-3 w-3" /> Resume Interview
            </button>
          )}

          {/* Progressive Hidden Phase Reveal Pills (ACTIVE only) */}
          {hiddenPhases.map((phase) => {
            const isRevealed = session.revealedPhaseIds.includes(phase.id);
            const canReveal = !isRevealed && session.status === "ACTIVE";
            return (
              <button
                key={phase.id}
                type="button"
                data-testid={`reveal-phase-${phase.id}`}
                disabled={!canReveal}
                onClick={() =>
                  void handleControl(
                    { action: "REVEAL_PHASE", phaseId: phase.id },
                    `Revealed ${phase.title} to candidate workspace.`
                  )
                }
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  isRevealed
                    ? "bg-emerald-50 border-emerald-200 text-emerald-700 cursor-default"
                    : canReveal
                      ? "bg-indigo-50 hover:bg-indigo-100 border-indigo-200 text-indigo-700 cursor-pointer"
                      : "bg-slate-50 border-slate-200 text-slate-400 cursor-not-allowed"
                }`}
              >
                {isRevealed ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                {isRevealed ? `Revealed: ${phase.title}` : `Reveal ${phase.title}`}
              </button>
            );
          })}

          {(session.status === "ACTIVE" || session.status === "LOBBY" || session.status === "SCHEDULED") && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!followUpText.trim()) return;
                const ok = await handleControl(
                  { action: "SEND_FOLLOWUP", text: followUpText.trim() },
                  "Follow-up prompt delivered to candidate."
                );
                if (ok) setFollowUpText("");
              }}
              className="flex-1 min-w-[240px] flex gap-2"
            >
              <input
                data-testid="followup-input"
                value={followUpText}
                onChange={(e) => setFollowUpText(e.target.value)}
                placeholder="Send a live follow-up message to candidate..."
                className="flex-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs"
              />
              <button
                type="submit"
                data-testid="followup-send-btn"
                className="inline-flex items-center gap-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white px-3 py-1.5 text-xs font-medium cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" /> Send
              </button>
            </form>
          )}

          {(session.status === "EVALUATION_FAILED" || session.status === "REVIEWED") && (
            <button
              type="button"
              onClick={() =>
                void handleControl({ action: "RERUN_EVALUATION" }, "Triggered evaluation re-run.")
              }
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 px-2.5 py-1.5 text-xs font-medium cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Re-run Eval
            </button>
          )}

          {controlFeedback && (
            <span
              className={`text-xs font-medium px-2.5 py-1 rounded-lg border ${
                controlFeedbackIsError
                  ? "text-rose-700 bg-rose-50 border-rose-200"
                  : "text-emerald-700 bg-emerald-50 border-emerald-200"
              }`}
            >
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
            label:
              session.evaluation &&
              (session.evaluation.finalWeightedScore ?? session.evaluation.aiWeightedScore) !== null
                ? `Evaluation & Decision (${(session.evaluation.finalWeightedScore ?? session.evaluation.aiWeightedScore)!.toFixed(1)}/100)`
                : "Evaluation & Decision",
          },
        ].map((t) => (
          <button
            key={t.key}
            type="button"
            data-testid={`console-tab-${t.key}`}
            onClick={() => setActiveTab(t.key as typeof activeTab)}
            className={`px-4 py-2 text-xs font-semibold border-b-2 transition cursor-pointer ${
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
          <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <History className="h-4 w-4 text-indigo-600" />
                <span className="font-semibold text-slate-800">
                  {selectedSnapshotIdx === null
                    ? "Live Workspace"
                    : `Snapshot #${selectedSnapshotIdx + 1} (${session.snapshots[selectedSnapshotIdx]?.trigger})`}
                </span>
                {session.candidateActiveFile && (
                  <span className="text-[11px] font-mono text-slate-500">
                    (Candidate viewing: {session.candidateActiveFile})
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={selectedSnapshotIdx === null ? "live" : String(selectedSnapshotIdx)}
                  onChange={(e) => {
                    setHighlightedLine(null);
                    setSelectedSnapshotIdx(e.target.value === "live" ? null : Number(e.target.value));
                  }}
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
                  data-testid="console-file-select"
                  value={displayedFile?.path || ""}
                  onChange={(e) => {
                    setFollowCandidate(false);
                    setHighlightedLine(null);
                    setSelectedFilePath(e.target.value);
                  }}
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
                  filePath={displayedFile.path}
                  value={displayedFile.content}
                  language={session.problemSnapshot.language}
                  highlightLine={highlightedLine}
                  readOnly
                  testId="console-code-viewer"
                />
              )}
            </div>
          </div>

          <div className="lg:col-span-5 space-y-5">
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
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
                      id={`console-chat-${m.id}`}
                      className={`rounded-lg p-2.5 border transition ${
                        highlightedChatId === m.id
                          ? "bg-amber-50 border-amber-400 ring-2 ring-amber-300/60"
                          : m.role === "USER"
                            ? "bg-indigo-50/70 border-indigo-200"
                            : "bg-slate-50 border-slate-200"
                      }`}
                    >
                      <div className="flex items-center justify-between text-[10px] text-slate-500 mb-1">
                        <span className="font-semibold flex items-center gap-1.5">
                          {m.role}
                          {m.planMode && (
                            <span className="px-1 rounded bg-sky-100 text-sky-700">Plan</span>
                          )}
                        </span>
                        <span className="space-x-2">
                          {m.appliedCount > 0 && (
                            <span className="text-emerald-700 font-semibold">
                              Applied ×{m.appliedCount}
                            </span>
                          )}
                          {(m.hunksKept || 0) > 0 && (
                            <span className="text-emerald-700">Kept {m.hunksKept}</span>
                          )}
                          {(m.hunksUndone || 0) > 0 && (
                            <span className="text-rose-600 font-semibold">
                              Undid {m.hunksUndone}
                            </span>
                          )}
                          {m.inputTokens + m.outputTokens > 0 && (
                            <span>{m.inputTokens + m.outputTokens} tok</span>
                          )}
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
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-800 flex items-center gap-1.5">
                  <Terminal className="h-4 w-4 text-emerald-600" />
                  Test Execution History ({session.runs.length})
                </span>
              </div>
              <div
                className="max-h-56 overflow-y-auto divide-y divide-slate-100 text-xs"
                data-testid="console-runs-list"
              >
                {session.runs.length === 0 ? (
                  <div className="text-slate-400 text-center py-6">No test runs recorded yet.</div>
                ) : (
                  session.runs.map((r) => (
                    <div
                      key={r.id}
                      id={`console-run-${r.id}`}
                      className={`p-3 flex items-center justify-between transition ${
                        highlightedRunId === r.id ? "bg-amber-50 ring-1 ring-inset ring-amber-400" : ""
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        {r.status === "PASSED" ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                        ) : (
                          <XCircle className="h-4 w-4 text-rose-600" />
                        )}
                        <div>
                          <span className="font-semibold text-slate-900">
                            {r.kind === "HIDDEN_EVAL"
                              ? "Hidden Eval Suite"
                              : r.kind === "VISIBLE_EVAL"
                                ? "Final Visible Eval"
                                : "Visible Tests"}
                          </span>
                          {r.testNameFilter && (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-mono text-[10px]">
                              single: {r.testNameFilter}
                            </span>
                          )}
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
                <div
                  key={n.id}
                  className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs space-y-1"
                >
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
                        evt.type === "INTEGRITY_SIGNAL" || evt.type === "AI_ERROR"
                          ? "text-amber-700"
                          : "text-slate-800"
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

      {/* TAB 3: EVALUATION & DECISION (Compact above-the-fold layout!) */}
      {activeTab === "evaluation" && (
        <div className="space-y-4">
          {!session.evaluation ||
          session.status === "EVALUATING" ||
          session.evaluation.status === "RUNNING" ? (
            <div className="bg-white rounded-xl border border-slate-200 p-10 text-center space-y-2">
              <Sparkles className="h-8 w-8 text-indigo-500 mx-auto" />
              <h2 className="font-semibold text-slate-900">
                {session.status === "EVALUATING" || session.evaluation?.status === "RUNNING"
                  ? "Automated Evaluation In Progress"
                  : "Automated Evaluation Pending"}
              </h2>
              <p className="text-xs text-slate-500">
                {session.status === "EVALUATING" || session.evaluation?.status === "RUNNING"
                  ? "Hidden tests and grounded rubric evaluation are currently running. This view updates automatically when finished."
                  : "Once the candidate submits (or you end the interview), hidden tests and grounded rubric evaluation run automatically."}
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {session.evaluation.status === "FAILED" && session.status !== "DECIDED" && (
                <div className="bg-rose-50 rounded-xl border border-rose-200 p-4 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-800">
                  <div>
                    <div className="font-semibold flex items-center gap-1.5">
                      <ShieldAlert className="h-4 w-4" /> Automated Evaluation Failed — Manual Scoring Available
                    </div>
                    <p className="mt-1">{session.evaluation.errorMessage}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      void handleControl({ action: "RERUN_EVALUATION" }, "Retrying evaluation...")
                    }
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
                        session.evaluation.aiWeightedScore !== null
                          ? `${session.evaluation.aiWeightedScore.toFixed(1)}`
                          : "—",
                      testId: "eval-ai-score",
                    },
                    {
                      label: "Hidden Tests",
                      value: (() => {
                        const m = session.evaluation.deterministicMetrics;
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
                        const m = session.evaluation.deterministicMetrics;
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
                      value: `${session.evaluation.deterministicMetrics.hunksKept ?? 0}/${session.evaluation.deterministicMetrics.hunksUndone ?? 0}`,
                      testId: "eval-hunk-review",
                    },
                    {
                      label: "AI Applies",
                      value: `${session.evaluation.deterministicMetrics.aiApplyCount ?? 0}`,
                      testId: "eval-ai-applies",
                    },
                  ].map((kpi) => (
                    <div key={kpi.label} className="bg-white rounded-xl border border-slate-200 px-3 py-2.5">
                      <div className="text-[10px] text-slate-500 uppercase tracking-wide">{kpi.label}</div>
                      <div
                        data-testid={kpi.testId}
                        className="text-base font-semibold text-slate-900 tabular-nums mt-0.5"
                      >
                        {kpi.value}
                      </div>
                    </div>
                  ))}
                </div>

                {/* Rubric Dimension Cards (visible immediately above the fold!) */}
                <div className="space-y-2.5">
                  {session.rubricSnapshot.map((dim) => {
                    const dimPhaseId = (dim as { phaseId?: string }).phaseId;
                    const isApplicable =
                      !dimPhaseId || (session.revealedPhaseIds ?? []).includes(dimPhaseId);
                    const aiDim = session.evaluation!.aiDimensionScores.find(
                      (d) => d.dimensionKey === dim.key
                    );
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
                                  onClick={() => handleJumpToEvidence(ref)}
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
                    {session.evaluation.aiSummary}
                  </p>
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <div className="rounded-lg bg-emerald-50/70 border border-emerald-200 p-2.5">
                      <div className="font-semibold text-emerald-800 mb-1">Strengths</div>
                      <ul className="list-disc list-inside space-y-0.5 text-emerald-900">
                        {session.evaluation.aiStrengths.map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ul>
                    </div>
                    <div className="rounded-lg bg-amber-50/70 border border-amber-200 p-2.5">
                      <div className="font-semibold text-amber-800 mb-1">Risks / Gaps</div>
                      <ul className="list-disc list-inside space-y-0.5 text-amber-900">
                        {session.evaluation.aiRisks.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                  {session.evaluation.openQuestions && session.evaluation.openQuestions.length > 0 && (
                    <div
                      data-testid="eval-debrief-questions"
                      className="rounded-lg bg-indigo-50/60 border border-indigo-200 p-2.5"
                    >
                      <div className="font-semibold text-indigo-900 mb-1">
                        Recommended Debrief Questions
                      </div>
                      <ul className="list-disc list-inside space-y-0.5 text-indigo-950">
                        {session.evaluation.openQuestions.map((q, i) => (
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
                  onSubmit={handleSubmitDecision}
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
                        {session.evaluation.aiWeightedScore !== null && (
                          <span
                            data-testid="human-ai-delta-preview"
                            className="px-2 py-1 rounded-lg bg-slate-100 text-slate-700 font-mono text-[11px] font-medium tabular-nums"
                          >
                            Delta:{" "}
                            {(() => {
                              const d =
                                Math.round(
                                  (previewFinalScore - session.evaluation.aiWeightedScore) * 10
                                ) / 10;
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
                      onChange={(e) => setDecision(e.target.value)}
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
                      onChange={(e) => setInterviewerSummary(e.target.value)}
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
                      onChange={(e) => setDecisionRationale(e.target.value)}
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

                  {session.evaluation.decidedAt && (
                    <div
                      data-testid="decision-recorded-banner"
                      className="rounded-lg bg-emerald-50 border border-emerald-200 p-3 text-xs text-emerald-800"
                    >
                      Decision <strong>{session.evaluation.decision}</strong> recorded by{" "}
                      {session.evaluation.decidedBy?.name} (Human-AI Delta:{" "}
                      {session.evaluation.humanAiDelta !== null
                        ? session.evaluation.humanAiDelta
                        : "N/A (Manual)"}
                      ).
                    </div>
                  )}
                </form>
              </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
