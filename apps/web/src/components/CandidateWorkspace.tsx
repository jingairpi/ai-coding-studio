"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock,
  FileCode2,
  Loader2,
  Play,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  Undo2,
  XCircle,
} from "lucide-react";
import { CodeEditor } from "./CodeEditor";

interface CandidateFile {
  path: string;
  content: string;
  readOnly: boolean;
  updatedAt: string;
}

interface CandidateChatMsg {
  id: string;
  seq: number;
  role: "USER" | "ASSISTANT";
  content: string;
  appliedCount: number;
  createdAt: string;
}

interface CandidateRun {
  id: string;
  seq: number;
  status: string;
  sandboxMode: string;
  passedCount: number;
  totalCount: number;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  testCases: Array<{ name: string; passed: boolean; durationMs?: number; error?: string }>;
  createdAt: string;
}

interface CandidateSessionDTO {
  sessionId: string;
  candidateName: string;
  status: string;
  durationSec: number;
  extraTimeSec: number;
  expiresAt: string | null;
  remainingSec: number;
  submittedAt: string | null;
  problem: {
    title: string;
    slug: string;
    descriptionMd: string;
    language: string;
    difficulty: string;
    version: number;
  };
  aiBudget: {
    modelDisplayName: string;
    allowFileContext: boolean;
    maxTurns: number;
    turnsUsed: number;
    turnsRemaining: number;
    maxTokens: number;
    tokensUsed: number;
    tokensRemaining: number;
  };
  followUpPrompts: Array<{ id: string; text: string; sentAt: string; authorName: string }>;
  files: CandidateFile[];
  aiMessages: CandidateChatMsg[];
  visibleRuns: CandidateRun[];
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function parseCodeBlocks(content: string): Array<{ type: "text" | "code"; text: string; lang?: string }> {
  const parts: Array<{ type: "text" | "code"; text: string; lang?: string }> = [];
  const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: "text", text: content.slice(lastIndex, match.index) });
    }
    parts.push({ type: "code", lang: match[1] || "", text: match[2].replace(/\n$/, "") });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < content.length) {
    parts.push({ type: "text", text: content.slice(lastIndex) });
  }
  return parts;
}

export function CandidateWorkspace({ inviteToken }: { inviteToken: string }) {
  const [session, setSession] = useState<CandidateSessionDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [consentChecked, setConsentChecked] = useState(false);
  const [starting, setStarting] = useState(false);

  const [activePath, setActivePath] = useState<string>("");
  const [leftTab, setLeftTab] = useState<"problem" | "files">("problem");
  const [filesMap, setFilesMap] = useState<Record<string, CandidateFile>>({});
  const [saveState, setSaveState] = useState<"saved" | "saving" | "dirty">("saved");
  const [selectedCode, setSelectedCode] = useState("");
  const [newFileName, setNewFileName] = useState("");
  const [addingFile, setAddingFile] = useState(false);

  const [running, setRunning] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [remainingSec, setRemainingSec] = useState(0);

  const [chatInput, setChatInput] = useState("");
  const [includeLastError, setIncludeLastError] = useState(true);
  const [chatSending, setChatSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [undoApply, setUndoApply] = useState<{ path: string; previousContent: string } | null>(null);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hydrate = useCallback((dto: CandidateSessionDTO) => {
    setSession(dto);
    setRemainingSec(dto.remainingSec);
    const nextMap: Record<string, CandidateFile> = {};
    for (const f of dto.files) nextMap[f.path] = f;
    setFilesMap(nextMap);
    setActivePath((prev) => {
      if (prev && nextMap[prev]) return prev;
      const firstEditable = dto.files.find((f) => !f.readOnly);
      return firstEditable?.path ?? dto.files[0]?.path ?? "";
    });
  }, []);

  useEffect(() => {
    let mounted = true;
    async function join() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch("/api/candidate/join", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ inviteToken }),
        });
        const data = await res.json();
        if (!mounted) return;
        if (!res.ok) {
          setError(data.error || "Unable to open interview link");
          return;
        }
        hydrate(data.session);
      } catch {
        if (mounted) setError("Network error connecting to interview server.");
      } finally {
        if (mounted) setLoading(false);
      }
    }
    void join();
    return () => {
      mounted = false;
    };
  }, [inviteToken, hydrate]);

  // Countdown tick while ACTIVE
  useEffect(() => {
    if (!session || session.status !== "ACTIVE" || !session.expiresAt) return;
    const expiryMs = new Date(session.expiresAt).getTime();
    const tick = () => {
      const left = Math.max(0, Math.ceil((expiryMs - Date.now()) / 1000));
      setRemainingSec(left);
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [session?.status, session?.expiresAt]);

  // Candidate-safe SSE stream (Stage 3 DV-05): live follow-ups & timer extensions
  useEffect(() => {
    if (!session || (session.status !== "ACTIVE" && session.status !== "LOBBY")) return;
    const es = new EventSource("/api/candidate/stream");
    const onUpdate = async () => {
      try {
        const res = await fetch("/api/candidate/session");
        if (res.ok) {
          const data = await res.json();
          setSession(data.session);
          setRemainingSec(data.session.remainingSec);
        }
      } catch {
        // ignore transient refresh failure
      }
    };
    es.addEventListener("candidate_update", onUpdate);
    return () => {
      es.removeEventListener("candidate_update", onUpdate);
      es.close();
    };
  }, [session?.sessionId, session?.status]);

  // Neutral tab-blur integrity telemetry
  useEffect(() => {
    if (!session || session.status !== "ACTIVE") return;
    const onVis = () => {
      if (document.hidden) {
        void fetch("/api/candidate/events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "INTEGRITY_SIGNAL", signal: "TAB_BLUR" }),
        });
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [session?.status]);

  const activeFile = filesMap[activePath] ?? null;

  const persistFile = useCallback(async (path: string, content: string, createSnapshot = false) => {
    setSaveState("saving");
    try {
      const res = await fetch("/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, content, createSnapshot }),
      });
      if (res.ok) {
        setSaveState("saved");
      }
    } catch {
      setSaveState("dirty");
    }
  }, []);

  function handleCodeChange(newContent: string) {
    if (!activeFile || activeFile.readOnly) return;
    const targetPath = activeFile.path;
    setFilesMap((prev) => ({
      ...prev,
      [targetPath]: { ...prev[targetPath], content: newContent },
    }));
    setSaveState("dirty");
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      void persistFile(targetPath, newContent, false);
    }, 600);
  }

  async function handleStartInterview() {
    setStarting(true);
    setError(null);
    try {
      const res = await fetch("/api/candidate/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentAccepted: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Failed to start interview");
        return;
      }
      hydrate(data.session);
    } finally {
      setStarting(false);
    }
  }

  async function handleRunTests() {
    if (running) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    if (activeFile && !activeFile.readOnly) {
      await persistFile(activeFile.path, activeFile.content, false);
    }
    setRunning(true);
    try {
      const res = await fetch("/api/candidate/run", { method: "POST" });
      const data = await res.json();
      if (res.ok && data.run) {
        setSession((prev) =>
          prev ? { ...prev, visibleRuns: [data.run, ...prev.visibleRuns] } : prev
        );
      } else {
        setError(data.error || "Failed to execute tests");
      }
    } finally {
      setRunning(false);
    }
  }

  async function handleSendChat(e: React.FormEvent) {
    e.preventDefault();
    if (!chatInput.trim() || chatSending) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    if (activeFile && !activeFile.readOnly) {
      await persistFile(activeFile.path, activeFile.content, false);
    }
    setChatSending(true);
    setChatError(null);
    const msgText = chatInput.trim();
    setChatInput("");
    try {
      const res = await fetch("/api/candidate/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: msgText,
          activeFilePath: activeFile?.path ?? null,
          selectedCode: selectedCode || null,
          includeLastTestOutput: includeLastError,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setChatError(data.error || "AI request failed");
        setChatInput(msgText);
        return;
      }
      setSession((prev) =>
        prev
          ? {
              ...prev,
              aiMessages: [...prev.aiMessages, data.userMessage, data.assistantMessage],
              aiBudget: {
                ...prev.aiBudget,
                turnsUsed: data.budget.turnsUsed,
                turnsRemaining: data.budget.turnsRemaining,
                tokensUsed: data.budget.tokensUsed,
                tokensRemaining: data.budget.tokensRemaining,
              },
            }
          : prev
      );
    } finally {
      setChatSending(false);
    }
  }

  async function handleApplyCodeBlock(messageId: string, code: string) {
    const target = activeFile && !activeFile.readOnly
      ? activeFile
      : Object.values(filesMap).find((f) => !f.readOnly);
    if (!target) return;

    const previousContent = target.content;
    setActivePath(target.path);
    setFilesMap((prev) => ({
      ...prev,
      [target.path]: { ...target, content: code },
    }));
    setUndoApply({ path: target.path, previousContent });

    await persistFile(target.path, code, false);
    await fetch("/api/candidate/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "AI_CODE_APPLIED",
        messageId,
        filePath: target.path,
        linesInserted: code.split("\n").length,
        mode: "REPLACE_FILE",
      }),
    });
    setSession((prev) =>
      prev
        ? {
            ...prev,
            aiMessages: prev.aiMessages.map((m) =>
              m.id === messageId ? { ...m, appliedCount: m.appliedCount + 1 } : m
            ),
          }
        : prev
    );
  }

  async function handleUndoApply() {
    if (!undoApply) return;
    const { path, previousContent } = undoApply;
    setFilesMap((prev) => ({
      ...prev,
      [path]: { ...prev[path], content: previousContent },
    }));
    setUndoApply(null);
    await persistFile(path, previousContent, false);
  }

  async function handleCreateFile(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = newFileName.trim();
    if (!cleaned) return;
    const res = await fetch("/api/candidate/files", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: cleaned, content: "" }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error || "Could not create file");
      return;
    }
    setFilesMap((prev) => ({
      ...prev,
      [data.file.path]: {
        path: data.file.path,
        content: "",
        readOnly: false,
        updatedAt: data.file.updatedAt,
      },
    }));
    setActivePath(data.file.path);
    setNewFileName("");
    setAddingFile(false);
  }

  async function handleSubmitInterview() {
    if (submitting) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    if (activeFile && !activeFile.readOnly) {
      await persistFile(activeFile.path, activeFile.content, false);
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/candidate/submit", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setSession((prev) =>
          prev ? { ...prev, status: data.status, submittedAt: data.submittedAt } : prev
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  const latestRun = useMemo(() => session?.visibleRuns[0] ?? null, [session]);

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-200 flex items-center justify-center">
        <div className="flex items-center gap-3 text-sm">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-400" />
          Preparing your interview workspace...
        </div>
      </div>
    );
  }

  if (error && !session) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center space-y-4">
          <AlertTriangle className="h-10 w-10 text-rose-400 mx-auto" />
          <h1 className="text-lg font-semibold">Unable to Access Interview</h1>
          <p className="text-sm text-slate-400" data-testid="candidate-error">
            {error}
          </p>
        </div>
      </div>
    );
  }

  if (!session) return null;

  // LOBBY SCREEN
  if (session.status === "LOBBY" || session.status === "SCHEDULED") {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6">
        <div className="max-w-xl w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 space-y-6 shadow-2xl">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-indigo-500/15 text-indigo-300 text-xs font-medium">
              <Sparkles className="h-3.5 w-3.5" />
              AI-Assisted Coding Interview
            </span>
            <span className="text-xs text-slate-400 font-mono">
              {session.problem.language.toUpperCase()} • {Math.round(session.durationSec / 60)} min
            </span>
          </div>

          <div>
            <h1 className="text-2xl font-semibold text-white">{session.problem.title}</h1>
            <p className="text-sm text-slate-400 mt-1">
              Welcome, <span className="text-slate-200 font-medium">{session.candidateName}</span>.
            </p>
          </div>

          <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-4 space-y-2.5 text-xs text-slate-300">
            <div className="font-semibold text-slate-200 flex items-center gap-1.5">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              Environment &amp; Recording Notice
            </div>
            <ul className="space-y-1.5 list-disc list-inside text-slate-400">
              <li>
                You have access to an embedded AI assistant ({session.aiBudget.modelDisplayName})
                with a budget of <strong className="text-slate-200">{session.aiBudget.maxTurns} turns</strong>.
              </li>
              <li>
                All code edits, test runs, and AI chat interactions are persisted as interview
                artifacts for both automated rubric evaluation and interviewer review.
              </li>
              <li>
                Your work auto-saves continuously; if you reload this browser tab, your session will resume.
              </li>
            </ul>
          </div>

          <label className="flex items-start gap-3 cursor-pointer text-sm text-slate-300">
            <input
              type="checkbox"
              data-testid="consent-checkbox"
              checked={consentChecked}
              onChange={(e) => setConsentChecked(e.target.checked)}
              className="mt-1 h-4 w-4 rounded border-slate-600 bg-slate-800 text-indigo-500"
            />
            <span>
              I understand the interview rules and consent to code snapshots, test outputs, and AI
              assistant interactions being recorded for evaluation.
            </span>
          </label>

          <button
            type="button"
            data-testid="start-interview-btn"
            disabled={!consentChecked || starting}
            onClick={handleStartInterview}
            className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white font-medium py-3 px-4 text-sm transition cursor-pointer"
          >
            {starting ? "Starting Workspace..." : "Start Interview & Timer"}
          </button>
        </div>
      </div>
    );
  }

  // SUBMITTED / COMPLETED SCREEN
  if (session.status !== "ACTIVE") {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6">
        <div
          data-testid="candidate-submitted-view"
          className="max-w-lg w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center space-y-4"
        >
          <CheckCircle2 className="h-12 w-12 text-emerald-400 mx-auto" />
          <h1 className="text-2xl font-semibold text-white">Interview Submitted</h1>
          <p className="text-sm text-slate-400">
            Thank you, {session.candidateName}. Your final workspace, test runs, and AI collaboration
            transcript have been securely recorded for evaluation.
          </p>
          <div className="inline-flex items-center gap-2 rounded-lg bg-slate-950 border border-slate-800 px-3 py-1.5 text-xs text-slate-300 font-mono">
            Status: {session.status}
          </div>
        </div>
      </div>
    );
  }

  // ACTIVE IDE WORKSPACE
  const sortedFiles = Object.values(filesMap).sort((a, b) => a.path.localeCompare(b.path));

  return (
    <div className="h-screen flex flex-col bg-slate-950 text-slate-100 overflow-hidden">
      {/* Top IDE Bar */}
      <header className="h-12 shrink-0 bg-slate-900 border-b border-slate-800 px-4 flex items-center justify-between">
        <div className="flex items-center gap-3 min-w-0">
          <span className="font-semibold text-sm text-white truncate">{session.problem.title}</span>
          <span className="px-2 py-0.5 rounded bg-slate-800 text-[11px] font-mono text-indigo-300">
            {session.problem.language}
          </span>
          <span className="text-[11px] text-slate-400">
            {saveState === "saving" ? "Saving..." : saveState === "dirty" ? "Unsaved" : "Saved"}
          </span>
        </div>

        <div className="flex items-center gap-3">
          <div
            data-testid="candidate-timer"
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg font-mono text-xs tabular-nums ${
              remainingSec <= 300
                ? "bg-rose-500/20 text-rose-300 border border-rose-500/30"
                : "bg-slate-800 text-slate-200"
            }`}
          >
            <Clock className="h-3.5 w-3.5" />
            {formatClock(remainingSec)}
          </div>

          <button
            type="button"
            data-testid="run-tests-btn"
            disabled={running}
            onClick={handleRunTests}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white px-3 py-1.5 text-xs font-medium transition cursor-pointer"
          >
            {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            Run Visible Tests
          </button>

          <button
            type="button"
            data-testid="submit-interview-btn"
            disabled={submitting}
            onClick={handleSubmitInterview}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white px-3 py-1.5 text-xs font-medium transition cursor-pointer"
          >
            {submitting ? "Submitting..." : "Submit Interview"}
          </button>
        </div>
      </header>

      {/* Live Interviewer Follow-Up Banner */}
      {session.followUpPrompts.length > 0 && (
        <div
          data-testid="followup-banner"
          className="bg-amber-500/15 border-b border-amber-500/30 px-4 py-2 text-xs text-amber-200 flex items-center gap-2"
        >
          <Sparkles className="h-4 w-4 text-amber-400 shrink-0" />
          <div className="truncate">
            <strong className="text-amber-100">Interviewer Follow-Up:</strong>{" "}
            {session.followUpPrompts[session.followUpPrompts.length - 1].text}
          </div>
        </div>
      )}

      {/* Main 3-Pane Split */}
      <div className="flex-1 flex min-h-0">
        {/* Left Pane: Problem + Files */}
        <aside className="w-72 shrink-0 border-r border-slate-800 bg-slate-900/60 flex flex-col min-h-0">
          <div className="flex border-b border-slate-800 text-xs">
            <button
              type="button"
              onClick={() => setLeftTab("problem")}
              className={`flex-1 py-2 font-medium cursor-pointer ${
                leftTab === "problem"
                  ? "text-white border-b-2 border-indigo-500"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Problem
            </button>
            <button
              type="button"
              onClick={() => setLeftTab("files")}
              className={`flex-1 py-2 font-medium cursor-pointer ${
                leftTab === "files"
                  ? "text-white border-b-2 border-indigo-500"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Files ({sortedFiles.length})
            </button>
          </div>

          {leftTab === "problem" ? (
            <div className="flex-1 overflow-y-auto p-4 text-xs text-slate-300 leading-relaxed whitespace-pre-wrap">
              {session.problem.descriptionMd}
              {session.followUpPrompts.length > 0 && (
                <div className="mt-4 pt-3 border-t border-slate-800 space-y-2">
                  <div className="font-semibold text-amber-300">Follow-up Requirements</div>
                  {session.followUpPrompts.map((f) => (
                    <div key={f.id} className="rounded bg-amber-500/10 border border-amber-500/20 p-2 text-amber-100">
                      {f.text}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {sortedFiles.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  data-testid={`file-tab-${f.path}`}
                  onClick={() => setActivePath(f.path)}
                  className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs font-mono transition cursor-pointer ${
                    activePath === f.path
                      ? "bg-indigo-600/25 text-indigo-200"
                      : "text-slate-300 hover:bg-slate-800"
                  }`}
                >
                  <span className="flex items-center gap-1.5 truncate">
                    <FileCode2 className="h-3.5 w-3.5 shrink-0" />
                    {f.path}
                  </span>
                  {f.readOnly && <span className="text-[10px] text-slate-500">RO</span>}
                </button>
              ))}

              {addingFile ? (
                <form onSubmit={handleCreateFile} className="p-1.5 flex gap-1">
                  <input
                    value={newFileName}
                    onChange={(e) => setNewFileName(e.target.value)}
                    placeholder="helpers.py"
                    className="flex-1 rounded bg-slate-950 border border-slate-700 px-2 py-1 text-xs text-white"
                  />
                  <button
                    type="submit"
                    className="px-2 py-1 rounded bg-indigo-600 text-xs text-white cursor-pointer"
                  >
                    Add
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => setAddingFile(true)}
                  className="w-full mt-2 flex items-center justify-center gap-1 py-1.5 rounded-lg border border-dashed border-slate-700 text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" /> New File
                </button>
              )}
            </div>
          )}
        </aside>

        {/* Center Pane: File Tabs + Editor + Test Output Console */}
        <section className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="h-9 shrink-0 bg-slate-900 border-b border-slate-800 px-2 flex items-center gap-1 overflow-x-auto">
            {sortedFiles.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => setActivePath(f.path)}
                className={`px-3 py-1 rounded text-xs font-mono transition cursor-pointer ${
                  activePath === f.path
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {f.path}
              </button>
            ))}
          </div>

          {undoApply && (
            <div className="bg-indigo-500/15 border-b border-indigo-500/30 px-4 py-1.5 text-xs text-indigo-200 flex items-center justify-between">
              <span>Applied AI code suggestion to {undoApply.path}</span>
              <button
                type="button"
                data-testid="undo-apply-btn"
                onClick={handleUndoApply}
                className="inline-flex items-center gap-1 rounded bg-indigo-600 hover:bg-indigo-500 px-2 py-0.5 text-white cursor-pointer"
              >
                <Undo2 className="h-3 w-3" /> Undo Apply
              </button>
            </div>
          )}

          <div className="flex-1 min-h-0">
            {activeFile && (
              <CodeEditor
                value={activeFile.content}
                language={activeFile.path.endsWith(".md") ? "markdown" : session.problem.language}
                readOnly={activeFile.readOnly}
                onChange={handleCodeChange}
                onSelectionChange={setSelectedCode}
                onLargePaste={(chars) => {
                  void fetch("/api/candidate/events", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      kind: "INTEGRITY_SIGNAL",
                      signal: "LARGE_PASTE",
                      detail: `${chars} chars pasted into ${activeFile.path}`,
                    }),
                  });
                }}
              />
            )}
          </div>

          {/* Bottom Test Output Drawer */}
          <div className="h-52 shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col">
            <div className="h-8 px-3 border-b border-slate-800 flex items-center justify-between text-xs bg-slate-900/80">
              <span className="flex items-center gap-1.5 font-medium text-slate-300">
                <Terminal className="h-3.5 w-3.5 text-emerald-400" />
                Visible Test Runner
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
                  Click &quot;Run Visible Tests&quot; to execute the visible test suite in the sandbox.
                </div>
              ) : (
                <>
                  {latestRun.testCases.length > 0 && (
                    <div className="grid grid-cols-1 gap-1">
                      {latestRun.testCases.map((tc, idx) => (
                        <div
                          key={idx}
                          className="flex items-start gap-2 rounded bg-slate-900 px-2.5 py-1.5 border border-slate-800"
                        >
                          {tc.passed ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 mt-0.5 shrink-0" />
                          ) : (
                            <XCircle className="h-3.5 w-3.5 text-rose-400 mt-0.5 shrink-0" />
                          )}
                          <div className="min-w-0">
                            <div className="text-slate-200">{tc.name}</div>
                            {tc.error && (
                              <pre className="text-[11px] text-rose-300 whitespace-pre-wrap mt-1">
                                {tc.error}
                              </pre>
                            )}
                          </div>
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
        </section>

        {/* Right Pane: AI Assistant Sidebar */}
        <aside className="w-96 shrink-0 border-l border-slate-800 bg-slate-900/80 flex flex-col min-h-0">
          <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Bot className="h-4 w-4 text-indigo-400" />
              <div>
                <div className="text-xs font-semibold text-white">AI Coding Assistant</div>
                <div className="text-[11px] text-slate-400">{session.aiBudget.modelDisplayName}</div>
              </div>
            </div>
            <div
              data-testid="ai-budget-badge"
              className="text-[11px] font-mono bg-slate-800 text-slate-300 px-2 py-1 rounded tabular-nums"
            >
              {session.aiBudget.turnsRemaining}/{session.aiBudget.maxTurns} turns
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-3" data-testid="ai-chat-feed">
            {session.aiMessages.length === 0 && (
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs text-slate-400 space-y-1.5">
                <div className="font-medium text-slate-200">Collaborate with AI</div>
                <p>
                  Ask questions about bugs, edge cases, or design trade-offs. Your active file (
                  <code className="text-indigo-300">{activeFile?.path || "none"}</code>) is
                  automatically included as context.
                </p>
              </div>
            )}

            {session.aiMessages.map((msg) => (
              <div
                key={msg.id}
                className={`rounded-xl p-3 text-xs leading-relaxed ${
                  msg.role === "USER"
                    ? "bg-indigo-600/20 border border-indigo-500/30 text-indigo-50 ml-4"
                    : "bg-slate-950 border border-slate-800 text-slate-200 mr-2"
                }`}
              >
                <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">
                  <span>{msg.role === "USER" ? "You" : "AI Assistant"}</span>
                  {msg.appliedCount > 0 && (
                    <span className="text-emerald-400">Applied ×{msg.appliedCount}</span>
                  )}
                </div>

                {msg.role === "USER" ? (
                  <div className="whitespace-pre-wrap">{msg.content}</div>
                ) : (
                  <div className="space-y-2">
                    {parseCodeBlocks(msg.content).map((part, idx) =>
                      part.type === "text" ? (
                        <div key={idx} className="whitespace-pre-wrap">
                          {part.text.trim()}
                        </div>
                      ) : (
                        <div
                          key={idx}
                          className="rounded-lg overflow-hidden border border-slate-700 bg-slate-900"
                        >
                          <div className="px-2.5 py-1.5 bg-slate-800/90 flex items-center justify-between text-[11px]">
                            <span className="font-mono text-slate-400">{part.lang || "code"}</span>
                            <button
                              type="button"
                              data-testid={`apply-code-btn-${msg.id}-${idx}`}
                              onClick={() => handleApplyCodeBlock(msg.id, part.text)}
                              className="inline-flex items-center gap-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white px-2 py-0.5 font-medium transition cursor-pointer"
                            >
                              <Sparkles className="h-3 w-3" />
                              Apply to {activeFile && !activeFile.readOnly ? activeFile.path : "File"}
                            </button>
                          </div>
                          <pre className="p-2.5 overflow-x-auto font-mono text-[11px] text-slate-100 max-h-60">
                            {part.text}
                          </pre>
                        </div>
                      )
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>

          <form onSubmit={handleSendChat} className="p-3 border-t border-slate-800 bg-slate-900 space-y-2">
            {chatError && (
              <div className="text-[11px] text-rose-300 bg-rose-950/60 border border-rose-800 rounded p-2">
                {chatError}
              </div>
            )}
            <label className="flex items-center gap-2 text-[11px] text-slate-400 cursor-pointer">
              <input
                type="checkbox"
                checked={includeLastError}
                onChange={(e) => setIncludeLastError(e.target.checked)}
                className="rounded border-slate-600 bg-slate-800"
              />
              Attach active file ({activeFile?.path || "none"}) &amp; latest test output
            </label>
            <div className="flex gap-2">
              <input
                data-testid="ai-chat-input"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                disabled={chatSending || session.aiBudget.turnsRemaining <= 0}
                placeholder="Ask AI to help debug or design..."
                className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="submit"
                data-testid="ai-chat-send"
                disabled={chatSending || !chatInput.trim() || session.aiBudget.turnsRemaining <= 0}
                className="rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white px-3 py-2 transition cursor-pointer"
              >
                {chatSending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              </button>
            </div>
          </form>
        </aside>
      </div>
    </div>
  );
}
