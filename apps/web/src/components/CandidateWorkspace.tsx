"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock,
  Compass,
  FileCode2,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  Undo2,
  XCircle,
} from "lucide-react";
import { formatDisplayTestName } from "@ais/shared";
import {
  createAsyncSingleFlightGuard,
  createCoalescedReconciler,
  evaluatePendingChatHydration,
  inspectTargetedTurnStatus,
  resolveRetryClientRequestId,
  type CoalescedReconciler,
  type PendingChatTurnState,
} from "@/lib/chat-recovery";
import {
  getPrecedingPendingApplyPaths,
  getUnblockedDeferredPaths,
  shouldDeferManualFileSave,
  sortDirtyFilesForFlush,
  type DirtyFileEntry,
  type FileSaveSource,
  type PendingApplyAttribution,
} from "@/lib/workspace-save-order";
import { BrandMark, useBrand } from "./BrandProvider";
import { CodeEditor } from "./CodeEditor";
import { CommandPalette, type PaletteAction } from "./CommandPalette";
import { MarkdownContent } from "./MarkdownContent";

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
  planMode?: boolean;
  clientRequestId?: string | null;
  appliedCount: number;
  hunksKept?: number;
  hunksUndone?: number;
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
  testNameFilter?: string | null;
  testCases: Array<{ name: string; passed: boolean; durationMs?: number; error?: string }>;
  createdAt: string;
}

interface CandidateSessionDTO {
  sessionId: string;
  candidateName: string;
  status: string;
  endedByInterviewer?: boolean;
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
  revealedPhases?: Array<{ id: string; title: string; filePaths: string[] }>;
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

function renderTextWithFileLinks(
  text: string,
  knownPaths: string[],
  onOpenFile: (path: string) => void
) {
  if (knownPaths.length === 0) return text;
  const escaped = knownPaths
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(\`?(?:${escaped.join("|")})\`?)`, "g");
  const segments = text.split(re);
  return segments.map((seg, i) => {
    const bare = seg.replace(/^`|`$/g, "");
    if (knownPaths.includes(bare)) {
      return (
        <button
          key={i}
          type="button"
          onClick={() => onOpenFile(bare)}
          className="inline font-mono text-indigo-300 hover:text-indigo-200 underline decoration-indigo-400/50 cursor-pointer"
        >
          {bare}
        </button>
      );
    }
    return <span key={i}>{seg}</span>;
  });
}

export function CandidateWorkspace({ inviteToken }: { inviteToken: string }) {
  const { brand } = useBrand();
  const [session, setSession] = useState<CandidateSessionDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phaseNotice, setPhaseNotice] = useState<string | null>(null);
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
  const [runningFilter, setRunningFilter] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [showSubmitConfirm, setShowSubmitConfirm] = useState(false);
  const [remainingSec, setRemainingSec] = useState(0);

  // Resizable IDE pane layout state
  const [leftWidth, setLeftWidth] = useState(320);
  const [rightWidth, setRightWidth] = useState(384);
  const [drawerHeight, setDrawerHeight] = useState(208);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);

  const startPaneResize = useCallback(
    (axis: "left" | "right" | "drawer", e: React.PointerEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const initLeft = leftWidth;
      const initRight = rightWidth;
      const initDrawer = drawerHeight;

      const onMove = (ev: PointerEvent) => {
        if (axis === "left") {
          setLeftWidth(Math.max(220, Math.min(540, initLeft + (ev.clientX - startX))));
        } else if (axis === "right") {
          setRightWidth(Math.max(280, Math.min(560, initRight - (ev.clientX - startX))));
        } else {
          setDrawerHeight(Math.max(120, Math.min(440, initDrawer - (ev.clientY - startY))));
        }
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [leftWidth, rightWidth, drawerHeight]
  );

  const [chatInput, setChatInput] = useState("");
  const [planMode, setPlanMode] = useState(false);
  const [includeLastError, setIncludeLastError] = useState(true);
  const [chatSending, setChatSending] = useState(false);
  const [pendingChatRecovery, setPendingChatRecovery] = useState(false);
  const [streamingText, setStreamingText] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [compactedBanner, setCompactedBanner] = useState(false);

  // Track active AI diff baseline per file for inline Keep/Undo hunk review
  const [diffBaselines, setDiffBaselines] = useState<
    Record<string, { baseline: string; messageId: string }>
  >({});
  const [undoApply, setUndoApply] = useState<{ path: string; previousContent: string } | null>(null);

  const saveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const fileRevisionRef = useRef<Map<string, number>>(new Map());
  const mutationSeqRef = useRef<number>(0);
  const dirtyContentsRef = useRef<Map<string, DirtyFileEntry>>(new Map());
  const pendingApplyQueueRef = useRef<Map<string, PendingApplyAttribution[]>>(new Map());
  const saveChainRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const deferredManualPathsRef = useRef<Set<string>>(new Set());
  const lastPeriodicSnapshotAtRef = useRef<number>(Date.now());
  const reconcilerRef = useRef<CoalescedReconciler | null>(null);
  const chatSendGuardRef = useRef(createAsyncSingleFlightGuard());
  const pendingChatTurnRef = useRef<PendingChatTurnState | null>(null);
  const restoredRetryRef = useRef<{ text: string; clientRequestId: string } | null>(null);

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

  const mergeSessionMonotonic = useCallback(
    (prev: CandidateSessionDTO | null, dto: CandidateSessionDTO): CandidateSessionDTO => {
      if (!prev || prev.sessionId !== dto.sessionId) return dto;
      const prevMaxSeq = prev.aiMessages.reduce((m, x) => Math.max(m, x.seq), 0);
      const nextMaxSeq = dto.aiMessages.reduce((m, x) => Math.max(m, x.seq), 0);
      const byId = new Map(prev.aiMessages.map((m) => [m.id, m]));
      for (const m of dto.aiMessages) {
        const existing = byId.get(m.id);
        byId.set(
          m.id,
          existing
            ? {
                ...m,
                appliedCount: Math.max(existing.appliedCount ?? 0, m.appliedCount ?? 0),
                hunksKept: Math.max(existing.hunksKept ?? 0, m.hunksKept ?? 0),
                hunksUndone: Math.max(existing.hunksUndone ?? 0, m.hunksUndone ?? 0),
              }
            : m
        );
      }
      const mergedMessages = Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
      // Union revealed phases and follow-up prompts monotonically so a delayed refresh never hides a revealed phase
      const phaseById = new Map((prev.revealedPhases ?? []).map((p) => [p.id, p]));
      for (const p of dto.revealedPhases ?? []) phaseById.set(p.id, p);
      const promptById = new Map((prev.followUpPrompts ?? []).map((p) => [p.id, p]));
      for (const p of dto.followUpPrompts ?? []) promptById.set(p.id, p);
      const keepPrevBudget =
        nextMaxSeq < prevMaxSeq ||
        dto.aiBudget.turnsUsed < prev.aiBudget.turnsUsed ||
        (dto.aiBudget.turnsUsed === prev.aiBudget.turnsUsed &&
          dto.aiBudget.tokensUsed < prev.aiBudget.tokensUsed);
      return {
        ...dto,
        revealedPhases: Array.from(phaseById.values()),
        followUpPrompts: Array.from(promptById.values()),
        aiMessages: mergedMessages,
        aiBudget: keepPrevBudget ? prev.aiBudget : dto.aiBudget,
      };
    },
    []
  );

  // Replay any in-flight AI stream (or just-committed reply) after a reload
  useEffect(() => {
    if (!session || session.status !== "ACTIVE") return;
    let active = true;
    const afterSeq = session.aiMessages.reduce((max, m) => Math.max(max, m.seq), 0);
    async function checkReplay() {
      let sawInFlightOrError = false;
      try {
        const res = await fetch(`/api/candidate/chat?replay=1&afterSeq=${afterSeq}`, {
          headers: { Accept: "text/event-stream" },
        });
        if (!active || res.status === 204) return;
        if (!res.ok || !res.body) {
          if (res.status >= 500 || res.status === 408 || res.status === 429) {
            sawInFlightOrError = true;
            setChatSending(true);
            const rec = await recoverInterruptedChatTurn(afterSeq, {
              accept204AsIdle: true,
            });
            if (active && (rec.outcome === "PENDING_REMOTE" || rec.outcome === "UNRESOLVED")) {
              pendingChatTurnRef.current = {
                baselineSeq: afterSeq,
                cursorSeq: rec.lastSeq,
                userAdmitted: rec.userAdmitted,
                startedAt: Date.now(),
              };
              setPendingChatRecovery(true);
              setChatError("Reconnecting to in-progress AI response...");
            } else if (active && rec.outcome !== "RECOVERED") {
              setChatError("Unable to reconnect to an in-flight AI response. Please retry.");
            }
          }
          return;
        }
        sawInFlightOrError = true;
        setChatSending(true);
        const { receivedTerminal, sawAdmittedUser } = await consumeSseChatStream(
          res.body,
          afterSeq
        );
        if (active && !receivedTerminal) {
          const rec = await recoverInterruptedChatTurn(afterSeq, {
            alreadyAdmitted: sawAdmittedUser,
          });
          if (active && (rec.outcome === "PENDING_REMOTE" || rec.outcome === "UNRESOLVED")) {
            pendingChatTurnRef.current = {
              baselineSeq: afterSeq,
              cursorSeq: rec.lastSeq,
              userAdmitted: rec.userAdmitted,
              startedAt: Date.now(),
            };
            setPendingChatRecovery(true);
            setChatError("Reconnecting to in-progress AI response...");
          } else if (active && rec.outcome !== "RECOVERED") {
            setChatError("Connection interrupted while resuming AI response.");
          }
        }
      } catch {
        if (!active) return;
        setChatSending(true);
        const rec = await recoverInterruptedChatTurn(afterSeq, {
          accept204AsIdle: !sawInFlightOrError,
        });
        if (active && (rec.outcome === "PENDING_REMOTE" || rec.outcome === "UNRESOLVED")) {
          pendingChatTurnRef.current = {
            baselineSeq: afterSeq,
            cursorSeq: rec.lastSeq,
            userAdmitted: rec.userAdmitted,
            startedAt: Date.now(),
          };
          setPendingChatRecovery(true);
          setChatError("Reconnecting to in-progress AI response...");
        } else if (active && rec.outcome !== "RECOVERED") {
          setChatError("Connection interrupted while resuming AI response.");
        }
      } finally {
        if (active) {
          setChatSending(false);
          setStreamingText(null);
        }
      }
    }
    void checkReplay();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.sessionId, session?.status]);

  // Independent persistent recovery loop for admitted OR ambiguous (outage-interrupted) AI turns.
  // Stays active until authoritative evidence confirms completion, failure, or non-admission
  // (preventing duplicate charging and stranded responses across network outages).
  useEffect(() => {
    if (!pendingChatRecovery) return;
    if (!session || session.status !== "ACTIVE") {
      pendingChatTurnRef.current = null;
      setPendingChatRecovery(false);
      return;
    }
    let cancelled = false;
    let wakePendingSleep: (() => void) | null = null;
    const onBrowserOnline = () => {
      wakePendingSleep?.();
    };
    window.addEventListener("online", onBrowserOnline);

    const sleepInterruptible = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakePendingSleep = null;
          resolve();
        }, ms);
        wakePendingSleep = () => {
          clearTimeout(timer);
          wakePendingSleep = null;
          resolve();
        };
      });

    const runPendingChatRecovery = async () => {
      // Never prematurely restore an ambiguous draft on a client-side wall-clock timeout while
      // offline: keep probing with bounded backoff (1.5s -> 3s -> 5s, plus immediate wake-up on
      // browser "online") until authoritative server contact confirms completion, failure, or
      // definitive non-admission (or auth/session status ends the interview).
      const backoffStepsMs = [1500, 3000, 5000];
      let consecutive204 = 0;
      let offlineAttempts = 0;

      while (!cancelled && pendingChatTurnRef.current) {
        const pending = pendingChatTurnRef.current;
        let got204 = false;
        let reachedServer = false;

        try {
          const qs = new URLSearchParams({
            replay: "1",
            afterSeq: String(pending.cursorSeq),
          });
          if (pending.clientRequestId) qs.set("clientRequestId", pending.clientRequestId);
          const replayRes = await fetch(`/api/candidate/chat?${qs.toString()}`, {
            headers: { Accept: "text/event-stream" },
          });
          if (cancelled) return;
          if (replayRes.status === 401 || replayRes.status === 403) {
            pendingChatTurnRef.current = null;
            setPendingChatRecovery(false);
            setStreamingText(null);
            return;
          }
          if (replayRes.status === 204) {
            reachedServer = true;
            got204 = true;
            consecutive204 += 1;
          } else if (replayRes.status === 200 && replayRes.body) {
            reachedServer = true;
            consecutive204 = 0;
            // Reset partial text before each replay because the server resends accumulated text.
            setStreamingText("");
            const streamRes = await consumeSseChatStream(
              replayRes.body,
              pending.baselineSeq,
              pending.clientRequestId,
              {
                onUserAdmitted: () => {
                  if (pendingChatTurnRef.current) {
                    pendingChatTurnRef.current.userAdmitted = true;
                    pendingChatTurnRef.current.draftText = undefined;
                  }
                },
                onObservedSeq: (seq) => {
                  if (pendingChatTurnRef.current && seq > pendingChatTurnRef.current.cursorSeq) {
                    pendingChatTurnRef.current.cursorSeq = seq;
                  }
                },
              }
            );
            if (cancelled) return;
            if (streamRes.receivedTerminal) {
              pendingChatTurnRef.current = null;
              setPendingChatRecovery(false);
              setStreamingText(null);
              return;
            }
            if (streamRes.definitiveNotFound && !pendingChatTurnRef.current?.userAdmitted) {
              const draftToRestore = pendingChatTurnRef.current?.draftText;
              const retryReqId = pendingChatTurnRef.current?.clientRequestId;
              pendingChatTurnRef.current = null;
              setPendingChatRecovery(false);
              setStreamingText(null);
              if (draftToRestore) {
                if (retryReqId) {
                  restoredRetryRef.current = { text: draftToRestore, clientRequestId: retryReqId };
                }
                setChatInput((cur) => cur || draftToRestore);
              }
              setChatError(
                "Connection was lost before your message reached the AI assistant. Your prompt has been restored — please retry."
              );
              return;
            }
          }
        } catch {
          consecutive204 = 0;
        }

        // Also check authoritative session hydration (compares against immutable baselineSeq!)
        try {
          const sessRes = await fetch("/api/candidate/session");
          if (cancelled) return;
          if (sessRes.status === 401 || sessRes.status === 403) {
            pendingChatTurnRef.current = null;
            setPendingChatRecovery(false);
            setStreamingText(null);
            return;
          }
          if (sessRes.ok && pendingChatTurnRef.current) {
            reachedServer = true;
            const data = await sessRes.json();
            const dto: CandidateSessionDTO = data.session;
            setSession((prev) => mergeSessionMonotonic(prev, dto));
            const curPending = pendingChatTurnRef.current;
            const decision = evaluatePendingChatHydration(
              curPending,
              dto.aiMessages,
              got204,
              consecutive204
            );
            curPending.cursorSeq = decision.nextCursorSeq;
            if (decision.resetConsecutive204) {
              consecutive204 = 0;
            }
            if (decision.userAdmitted) {
              curPending.userAdmitted = true;
              curPending.draftText = undefined;
            }
            if (decision.action === "RESOLVED_COMPLETED") {
              pendingChatTurnRef.current = null;
              setPendingChatRecovery(false);
              setStreamingText(null);
              setChatError(null);
              return;
            }
            if (decision.action === "RESOLVED_FAILED") {
              pendingChatTurnRef.current = null;
              setPendingChatRecovery(false);
              setStreamingText(null);
              setChatError(
                "The previous AI assistant turn did not complete. Your turn budget was preserved; you may retry."
              );
              return;
            }
            if (decision.action === "RESOLVED_NOT_ADMITTED") {
              const draftToRestore = curPending.draftText;
              const retryReqId = curPending.clientRequestId;
              pendingChatTurnRef.current = null;
              setPendingChatRecovery(false);
              setStreamingText(null);
              if (draftToRestore) {
                if (retryReqId) {
                  restoredRetryRef.current = { text: draftToRestore, clientRequestId: retryReqId };
                }
                setChatInput((cur) => cur || draftToRestore);
              }
              setChatError(
                "Connection was lost before your message reached the AI assistant. Your prompt has been restored — please retry."
              );
              return;
            }
            if (decision.action === "RESOLVED_IDLE") {
              pendingChatTurnRef.current = null;
              setPendingChatRecovery(false);
              setStreamingText(null);
              setChatError(null);
              return;
            }
          }
        } catch {
          // stay alive and retry until authoritative reconciliation
        }

        offlineAttempts = reachedServer ? 0 : Math.min(offlineAttempts + 1, backoffStepsMs.length - 1);
        const delayMs = backoffStepsMs[offlineAttempts];
        await sleepInterruptible(delayMs);
      }
    };

    void runPendingChatRecovery();
    return () => {
      cancelled = true;
      window.removeEventListener("online", onBrowserOnline);
      wakePendingSleep?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingChatRecovery, session?.sessionId, session?.status]);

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

  // Candidate-safe SSE stream: follow-ups, revealed phases, time extensions, end/resume
  useEffect(() => {
    if (!session || session.status === "DECIDED") return;
    let disposed = false;
    let hasConnectedOnce = false;
    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const reconciler = createCoalescedReconciler(async () => {
      if (disposed) return "auth_error";
      const res = await fetch("/api/candidate/session");
      if (disposed) return "auth_error";
      if (res.status === 401 || res.status === 403) {
        es?.close();
        setSession(null);
        setError(
          "Your browser session is no longer bound to this interview. Please request a fresh link or reload if the interviewer reset access."
        );
        return "auth_error";
      }
      if (!res.ok) {
        return "retryable_error";
      }
      const data = await res.json();
      if (disposed) return "auth_error";
      const dto: CandidateSessionDTO = data.session;
      setSession((prev) => mergeSessionMonotonic(prev, dto));
      setRemainingSec(dto.remainingSec);
      setFilesMap((prev) => {
        const merged = { ...prev };
        for (const f of dto.files) {
          if (!merged[f.path] || f.readOnly) {
            merged[f.path] = f;
          }
        }
        return merged;
      });
      // Independently resolve an active pending chat turn ONLY if hydration confirms a
      // definitive terminal state; never clear while PENDING or unconfirmed.
      const pendingTurn = pendingChatTurnRef.current;
      if (pendingTurn) {
        const decision = evaluatePendingChatHydration(pendingTurn, dto.aiMessages, false, 0);
        pendingTurn.cursorSeq = decision.nextCursorSeq;
        if (decision.userAdmitted) {
          pendingTurn.userAdmitted = true;
          pendingTurn.draftText = undefined;
        }
        if (decision.action === "RESOLVED_COMPLETED") {
          pendingChatTurnRef.current = null;
          setPendingChatRecovery(false);
          setStreamingText(null);
          setChatError(null);
        } else if (decision.action === "RESOLVED_FAILED") {
          pendingChatTurnRef.current = null;
          setPendingChatRecovery(false);
          setStreamingText(null);
          setChatError(
            "The previous AI assistant turn did not complete. Your turn budget was preserved; you may retry."
          );
        }
      }
      return "ok";
    });
    reconcilerRef.current = reconciler;

    const onUpdate = (ev: MessageEvent) => {
      try {
        const evtData = JSON.parse(ev.data) as {
          type?: string;
          payload?: { title?: string; skippedFiles?: string[] };
        };
        if (evtData.type === "BINDING_RESET") {
          reconciler.dispose();
          es?.close();
          setSession(null);
          setError(
            "Your browser session binding was reset by the interviewer. Reload or open the invite link on your authorized browser to continue."
          );
          return;
        }
        if (
          evtData.type === "PHASE_REVEALED" &&
          Array.isArray(evtData.payload?.skippedFiles) &&
          evtData.payload.skippedFiles.length > 0
        ) {
          setPhaseNotice(
            `Phase revealed (${evtData.payload.title ?? "Follow-up"}): your existing edits were preserved for ${evtData.payload.skippedFiles.join(", ")}.`
          );
        }
      } catch {
        // ignore non-JSON frame
      }
      void reconciler.trigger();
    };

    const connectStream = () => {
      if (disposed) return;
      es = new EventSource("/api/candidate/stream");
      const currentEs = es;
      const onOpen = () => {
        if (hasConnectedOnce || reconciler.hasPending()) {
          void reconciler.trigger();
        }
        hasConnectedOnce = true;
      };
      const onErr = () => {
        if (currentEs.readyState === EventSource.CLOSED && !disposed) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            connectStream();
            void reconciler.trigger();
          }, 3000);
        } else if (!disposed) {
          void reconciler.trigger();
        }
      };
      currentEs.addEventListener("candidate_update", onUpdate);
      currentEs.addEventListener("open", onOpen);
      currentEs.addEventListener("error", onErr);
    };

    connectStream();
    // Periodic reconciliation fallback runs across ALL non-DECIDED states (including SUBMITTED
    // waiting on INTERVIEW_RESUMED) and never cancels an already in-flight refresh.
    const reconcileFallbackTimer = setInterval(() => {
      if (!disposed && reconciler.hasPending() && !reconciler.isRunning()) {
        void reconciler.trigger();
      }
    }, 10_000);

    return () => {
      disposed = true;
      reconciler.dispose();
      if (reconcilerRef.current === reconciler) {
        reconcilerRef.current = null;
      }
      clearInterval(reconcileFallbackTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      es?.close();
    };
  }, [session?.sessionId, session?.status, mergeSessionMonotonic]);

  // Lightweight presence heartbeat + active file sync while ACTIVE
  useEffect(() => {
    if (!session || session.status !== "ACTIVE") return;
    const sendPresence = () => {
      void fetch("/api/candidate/presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activeFilePath: activePath || null }),
      }).catch(() => undefined);
      const rec = reconcilerRef.current;
      if (rec && rec.hasPending() && !rec.isRunning()) {
        void rec.trigger();
      }
    };
    sendPresence();
    const timer = setInterval(sendPresence, 10_000);
    return () => clearInterval(timer);
  }, [session?.sessionId, session?.status, activePath]);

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
  const knownFilePaths = useMemo(() => Object.keys(filesMap).sort(), [filesMap]);

  // Clear stale code selection whenever candidate switches files
  useEffect(() => {
    setSelectedCode("");
  }, [activePath]);

  const markDirty = useCallback(
    (
      path: string,
      content: string,
      source: FileSaveSource = "MANUAL"
    ): { rev: number; opSeq: number } => {
      const rev = (fileRevisionRef.current.get(path) ?? 0) + 1;
      const opSeq = ++mutationSeqRef.current;
      fileRevisionRef.current.set(path, rev);
      dirtyContentsRef.current.set(path, { content, rev, opSeq, source });
      return { rev, opSeq };
    },
    []
  );

  const persistFile = useCallback(
    (
      path: string,
      content: string,
      createSnapshot = false,
      expectedRev?: number,
      source: FileSaveSource = "MANUAL",
      expectedOpSeq?: number
    ): Promise<boolean> => {
      const targetRev = expectedRev ?? fileRevisionRef.current.get(path) ?? 0;
      const targetOpSeq =
        expectedOpSeq ?? dirtyContentsRef.current.get(path)?.opSeq ?? ++mutationSeqRef.current;
      const flushUnblockedDeferred = (excludePath: string) => {
        if (deferredManualPathsRef.current.size === 0) return;
        const readyPaths = getUnblockedDeferredPaths(
          deferredManualPathsRef.current,
          dirtyContentsRef.current,
          pendingApplyQueueRef.current
        );
        for (const deferredPath of readyPaths) {
          deferredManualPathsRef.current.delete(deferredPath);
          if (deferredPath === excludePath || saveTimersRef.current.has(deferredPath)) continue;
          const deferredEntry = dirtyContentsRef.current.get(deferredPath);
          if (deferredEntry) {
            void persistFile(
              deferredPath,
              deferredEntry.content,
              false,
              deferredEntry.rev,
              deferredEntry.source,
              deferredEntry.opSeq
            );
          }
        }
      };

      // Serialize all workspace file mutations on one session-wide chain so cross-file chronology
      // (e.g., recovered AI Apply on file A before manual edit on file B) is strictly preserved.
      const prevChain = saveChainRef.current;
      const nextChain = prevChain.then(async () => {
        // Never allow a manual edit without its own pending Apply to overtake an earlier,
        // non-quota-blocked unresolved AI Apply on another file.
        if (
          shouldDeferManualFileSave(
            path,
            targetRev,
            targetOpSeq,
            source,
            pendingApplyQueueRef.current
          )
        ) {
          deferredManualPathsRef.current.add(path);
          if ((fileRevisionRef.current.get(path) ?? 0) === targetRev) {
            dirtyContentsRef.current.set(path, {
              content,
              rev: targetRev,
              opSeq: targetOpSeq,
              source,
            });
          }
          setSaveState("dirty");
          return false;
        }
        deferredManualPathsRef.current.delete(path);
        setSaveState("saving");
        try {
          const eligible = (pendingApplyQueueRef.current.get(path) ?? []).filter(
            (a) => a.rev <= targetRev
          );
          const batch = eligible.slice(-100);
          const res = await fetch("/api/candidate/files", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              path,
              content,
              createSnapshot,
              source,
              ...(batch.length > 0
                ? {
                    applyAttributions: batch.map((a) => ({
                      clientApplyId: a.clientApplyId,
                      messageId: a.messageId,
                      linesInserted: a.linesInserted,
                      mode: "REPLACE_FILE" as const,
                    })),
                  }
                : {}),
            }),
          });
          if (!res.ok) {
            const isQuotaReject = res.status === 413;
            for (const a of eligible) {
              a.quotaBlocked = isQuotaReject;
            }
            if ((fileRevisionRef.current.get(path) ?? 0) === targetRev) {
              dirtyContentsRef.current.set(path, {
                content,
                rev: targetRev,
                opSeq: targetOpSeq,
                source,
              });
            }
            if (isQuotaReject) {
              flushUnblockedDeferred(path);
            }
            setSaveState("dirty");
            return false;
          }
          if (eligible.length > 0) {
            const consumedIds = new Set(eligible.map((a) => a.clientApplyId));
            const remaining = (pendingApplyQueueRef.current.get(path) ?? []).filter(
              (a) => !consumedIds.has(a.clientApplyId)
            );
            if (remaining.length === 0) pendingApplyQueueRef.current.delete(path);
            else pendingApplyQueueRef.current.set(path, remaining);

            const deltaByMsg = new Map<string, number>();
            for (const a of batch) {
              deltaByMsg.set(a.messageId, (deltaByMsg.get(a.messageId) ?? 0) + 1);
            }
            setSession((prev) =>
              prev
                ? {
                    ...prev,
                    aiMessages: prev.aiMessages.map((m) => {
                      const delta = deltaByMsg.get(m.id);
                      return delta ? { ...m, appliedCount: m.appliedCount + delta } : m;
                    }),
                  }
                : prev
            );
          }
          if (dirtyContentsRef.current.get(path)?.rev === targetRev) {
            dirtyContentsRef.current.delete(path);
          }
          if (eligible.length > 0) {
            flushUnblockedDeferred(path);
          }
          setSaveState(dirtyContentsRef.current.size === 0 ? "saved" : "dirty");
          return true;
        } catch {
          if ((fileRevisionRef.current.get(path) ?? 0) === targetRev) {
            dirtyContentsRef.current.set(path, {
              content,
              rev: targetRev,
              opSeq: targetOpSeq,
              source,
            });
          }
          setSaveState("dirty");
          return false;
        }
      });
      saveChainRef.current = nextChain.catch(() => false);
      return nextChain;
    },
    []
  );

  const flushAllDirtyFiles = useCallback(async (): Promise<boolean> => {
    for (const timer of saveTimersRef.current.values()) {
      clearTimeout(timer);
    }
    saveTimersRef.current.clear();

    // Flush non-quota-blocked files in exact mutation chronology first, then quota-blocked
    // files last so shrinking manual edits can free workspace quota before retrying 413 Applies.
    const entries = sortDirtyFilesForFlush(
      dirtyContentsRef.current,
      pendingApplyQueueRef.current
    );
    for (const [path] of entries) {
      deferredManualPathsRef.current.delete(path);
    }
    const pendingPromises: Array<Promise<boolean>> = [];
    for (const [path, entry] of entries) {
      pendingPromises.push(
        persistFile(path, entry.content, false, entry.rev, entry.source, entry.opSeq)
      );
    }

    if (pendingPromises.length === 0) {
      await saveChainRef.current;
      return dirtyContentsRef.current.size === 0;
    }
    const results = await Promise.all(pendingPromises);
    return results.every(Boolean);
  }, [persistFile]);

  function applyProgrammaticFileUpdate(
    targetPath: string,
    newContent: string,
    source: "AI_APPLY" | "AI_UNDO"
  ) {
    setFilesMap((prev) => ({
      ...prev,
      [targetPath]: { ...prev[targetPath], content: newContent },
    }));
    const existingTimer = saveTimersRef.current.get(targetPath);
    if (existingTimer) {
      clearTimeout(existingTimer);
      saveTimersRef.current.delete(targetPath);
    }
    const { rev, opSeq } = markDirty(targetPath, newContent, source);
    setSaveState("dirty");
    void persistFile(targetPath, newContent, false, rev, source, opSeq);
  }

  function handleCodeChange(newContent: string) {
    if (!activeFile || activeFile.readOnly || submitting) return;
    const targetPath = activeFile.path;
    // End any active AI diff review / whole-file undo on manual edits so Undo All can never erase manual candidate work
    setUndoApply((prev) => (prev && prev.path === targetPath ? null : prev));
    setDiffBaselines((prev) => {
      if (!prev[targetPath]) return prev;
      const next = { ...prev };
      delete next[targetPath];
      return next;
    });
    setFilesMap((prev) => ({
      ...prev,
      [targetPath]: { ...prev[targetPath], content: newContent },
    }));
    const { rev, opSeq } = markDirty(targetPath, newContent);
    setSaveState("dirty");
    const existingTimer = saveTimersRef.current.get(targetPath);
    if (existingTimer) clearTimeout(existingTimer);
    saveTimersRef.current.set(
      targetPath,
      setTimeout(() => {
        saveTimersRef.current.delete(targetPath);
        deferredManualPathsRef.current.delete(targetPath);
        // Retry only earlier, non-quota-blocked pending AI Applies first so cross-file
        // recovery preserves AI_CODE_APPLIED -> manual FILE_SAVED chronology without
        // delaying earlier manual edits behind later Applies or blocking 413 quota recovery.
        const precedingPaths = getPrecedingPendingApplyPaths(
          targetPath,
          opSeq,
          dirtyContentsRef.current,
          pendingApplyQueueRef.current
        );
        for (const otherPath of precedingPaths) {
          const otherDirty = dirtyContentsRef.current.get(otherPath);
          if (otherDirty) {
            const otherTimer = saveTimersRef.current.get(otherPath);
            if (otherTimer) {
              clearTimeout(otherTimer);
              saveTimersRef.current.delete(otherPath);
            }
            deferredManualPathsRef.current.delete(otherPath);
            void persistFile(
              otherPath,
              otherDirty.content,
              false,
              otherDirty.rev,
              otherDirty.source,
              otherDirty.opSeq
            );
          }
        }
        const now = Date.now();
        const shouldSnapshot = now - lastPeriodicSnapshotAtRef.current >= 60_000;
        if (shouldSnapshot) lastPeriodicSnapshotAtRef.current = now;
        void persistFile(targetPath, newContent, shouldSnapshot, rev, "MANUAL", opSeq);
      }, 500)
    );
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
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Failed to start interview");
        return;
      }
      hydrate(data.session);
    } catch {
      setError("Network error while starting interview. Please retry.");
    } finally {
      setStarting(false);
    }
  }

  async function handleRunTests(testNameFilter?: string) {
    if (running) return;
    const saved = await flushAllDirtyFiles();
    if (!saved) {
      setError("Failed to save pending file edits before running tests. Please retry.");
      return;
    }
    setRunning(true);
    setRunningFilter(testNameFilter ?? null);
    setError(null);
    try {
      const res = await fetch("/api/candidate/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(testNameFilter ? { testNameFilter } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.run) {
        setSession((prev) =>
          prev ? { ...prev, visibleRuns: [data.run, ...prev.visibleRuns] } : prev
        );
      } else {
        setError(data.error || "Failed to execute tests");
      }
    } catch {
      setError("Network error while executing tests. Please retry.");
    } finally {
      setRunning(false);
      setRunningFilter(null);
    }
  }

  async function consumeSseChatStream(
    body: ReadableStream<Uint8Array>,
    minAssistantSeq?: number,
    expectedClientRequestId?: string,
    callbacks?: {
      onUserAdmitted?: () => void;
      onObservedSeq?: (seq: number) => void;
    }
  ): Promise<{
    receivedTerminal: boolean;
    sawAdmittedUser: boolean;
    definitiveNotFound: boolean;
  }> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let receivedTerminal = false;
    let sawAdmittedUser = false;
    let definitiveNotFound = false;

    const processFrame = (frame: string) => {
      const lines = frame.split("\n");
      let eventName = "message";
      let dataStr = "";
      for (const line of lines) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      if (!dataStr) return;
      const parsed = JSON.parse(dataStr);

      if (eventName === "user" && parsed.userMessage) {
        if (typeof parsed.userMessage.seq === "number") {
          callbacks?.onObservedSeq?.(parsed.userMessage.seq);
        }
        if (
          !expectedClientRequestId ||
          parsed.userMessage.clientRequestId === expectedClientRequestId
        ) {
          sawAdmittedUser = true;
          callbacks?.onUserAdmitted?.();
        }
        setSession((prev) => {
          if (!prev) return prev;
          if (prev.aiMessages.some((m) => m.id === parsed.userMessage.id)) return prev;
          return {
            ...prev,
            aiMessages: [...prev.aiMessages, parsed.userMessage].sort((a, b) => a.seq - b.seq),
          };
        });
      } else if (eventName === "delta" && typeof parsed.text === "string") {
        setStreamingText((prev) => (prev ?? "") + parsed.text);
      } else if (eventName === "done" && parsed.assistantMessage) {
        if (typeof parsed.assistantMessage.seq === "number") {
          callbacks?.onObservedSeq?.(parsed.assistantMessage.seq);
        }
        const matchesRequest =
          !expectedClientRequestId ||
          parsed.userMessage?.clientRequestId === expectedClientRequestId;
        const isFreshDone = expectedClientRequestId
          ? matchesRequest
          : minAssistantSeq === undefined || parsed.assistantMessage.seq > minAssistantSeq;
        if (isFreshDone) {
          receivedTerminal = true;
          sawAdmittedUser = true;
          callbacks?.onUserAdmitted?.();
          setChatError(null);
        }
        setStreamingText(null);
        if (parsed.compactedHistory) setCompactedBanner(true);
        setSession((prev) => {
          if (!prev) return prev;
          const byId = new Map(prev.aiMessages.map((m) => [m.id, m]));
          const mergeMsg = (incoming: CandidateChatMsg) => {
            const existing = byId.get(incoming.id);
            byId.set(
              incoming.id,
              existing
                ? {
                    ...incoming,
                    appliedCount: Math.max(existing.appliedCount ?? 0, incoming.appliedCount ?? 0),
                    hunksKept: Math.max(existing.hunksKept ?? 0, incoming.hunksKept ?? 0),
                    hunksUndone: Math.max(existing.hunksUndone ?? 0, incoming.hunksUndone ?? 0),
                  }
                : incoming
            );
          };
          if (parsed.userMessage) mergeMsg(parsed.userMessage);
          mergeMsg(parsed.assistantMessage);
          const mergedMessages = Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
          const nextBudget = parsed.budget;
          const isBudgetNewer =
            Boolean(nextBudget) &&
            (nextBudget.turnsUsed > prev.aiBudget.turnsUsed ||
              (nextBudget.turnsUsed === prev.aiBudget.turnsUsed &&
                nextBudget.tokensUsed >= prev.aiBudget.tokensUsed));
          return {
            ...prev,
            aiMessages: mergedMessages,
            aiBudget: isBudgetNewer
              ? {
                  ...prev.aiBudget,
                  turnsUsed: nextBudget.turnsUsed,
                  turnsRemaining: nextBudget.turnsRemaining,
                  tokensUsed: nextBudget.tokensUsed,
                  tokensRemaining: nextBudget.tokensRemaining,
                }
              : prev.aiBudget,
          };
        });
      } else if (eventName === "not_found") {
        if (!expectedClientRequestId || parsed.clientRequestId === expectedClientRequestId) {
          definitiveNotFound = true;
        }
      } else if (eventName === "error") {
        // Only treat an error frame as terminal for this send if it matches expectedClientRequestId
        // (when supplied); an older turn's cached error must not discard a newer unsent draft.
        const matchesErrorReq =
          !expectedClientRequestId || parsed.clientRequestId === expectedClientRequestId;
        if (matchesErrorReq) {
          receivedTerminal = true;
          setStreamingText(null);
          setChatError(parsed.message || "AI assistant is temporarily unavailable.");
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";
      for (const frame of parts) {
        if (frame.trim()) processFrame(frame);
      }
    }
    if (buffer.trim()) processFrame(buffer);
    return { receivedTerminal, sawAdmittedUser, definitiveNotFound };
  }

  async function recoverInterruptedChatTurn(
    afterSeq: number,
    options?: {
      accept204AsIdle?: boolean;
      expectedClientRequestId?: string;
      alreadyAdmitted?: boolean;
    }
  ): Promise<{
    outcome: "RECOVERED" | "NOT_ADMITTED" | "PENDING_REMOTE" | "UNRESOLVED";
    userAdmitted: boolean;
    lastSeq: number;
  }> {
    const retryDelays = [400, 1000];
    let userAdmitted = Boolean(options?.alreadyAdmitted);
    let currentCursor = afterSeq;
    let consecutive204 = 0;
    const reqId = options?.expectedClientRequestId;

    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      let gotIdle204 = false;
      try {
        const qs = new URLSearchParams({ replay: "1", afterSeq: String(currentCursor) });
        if (reqId) qs.set("clientRequestId", reqId);
        const replayRes = await fetch(`/api/candidate/chat?${qs.toString()}`, {
          headers: { Accept: "text/event-stream" },
        });
        if (replayRes.status === 204) {
          gotIdle204 = true;
          consecutive204 += 1;
        } else if (replayRes.status === 200 && replayRes.body) {
          consecutive204 = 0;
          setStreamingText("");
          const { receivedTerminal, sawAdmittedUser, definitiveNotFound } =
            await consumeSseChatStream(replayRes.body, currentCursor, reqId, {
              onUserAdmitted: () => {
                userAdmitted = true;
              },
              onObservedSeq: (seq) => {
                if (seq > currentCursor) currentCursor = seq;
              },
            });
          if (sawAdmittedUser) userAdmitted = true;
          if (receivedTerminal) {
            return { outcome: "RECOVERED", userAdmitted: true, lastSeq: currentCursor };
          }
          if (definitiveNotFound && !userAdmitted) {
            return { outcome: "NOT_ADMITTED", userAdmitted: false, lastSeq: currentCursor };
          }
        }
      } catch {
        consecutive204 = 0;
      }

      try {
        const sessRes = await fetch("/api/candidate/session");
        if (sessRes.ok) {
          const data = await sessRes.json();
          const dto: CandidateSessionDTO = data.session;
          setSession((prev) => mergeSessionMonotonic(prev, dto));
          const maxObserved = dto.aiMessages.reduce((m, x) => Math.max(m, x.seq), currentCursor);
          if (maxObserved > currentCursor) currentCursor = maxObserved;
          if (reqId) {
            const status = inspectTargetedTurnStatus(dto.aiMessages, reqId);
            if (status.status === "COMPLETED") {
              setStreamingText(null);
              setChatError(null);
              return { outcome: "RECOVERED", userAdmitted: true, lastSeq: currentCursor };
            }
            if (status.status === "SUPERSEDED_FAILED") {
              setStreamingText(null);
              setChatError(
                "The previous AI assistant turn did not complete. Your turn budget was preserved; you may retry."
              );
              return { outcome: "RECOVERED", userAdmitted: true, lastSeq: currentCursor };
            }
            if (status.status === "PENDING") {
              // Targeted GET ?replay=1 never returns 204 once USER exists (it returns done,
              // error, or a live stream), so any prior 204s are stale pre-admission responses.
              userAdmitted = true;
              consecutive204 = 0;
            } else if (gotIdle204 && !userAdmitted && consecutive204 >= 2) {
              // Confirmed across two checks with no active lease and no persisted USER row:
              // safe to restore the unsent draft without risking a duplicate turn.
              return { outcome: "NOT_ADMITTED", userAdmitted: false, lastSeq: currentCursor };
            }
          } else {
            if (dto.aiMessages.some((m) => m.role === "USER" && m.seq > afterSeq)) {
              userAdmitted = true;
            }
            const hasCommittedReply = dto.aiMessages.some(
              (m) => m.role === "ASSISTANT" && m.seq > afterSeq
            );
            if (hasCommittedReply) {
              setStreamingText(null);
              setChatError(null);
              return { outcome: "RECOVERED", userAdmitted: true, lastSeq: currentCursor };
            }
            if (gotIdle204 && options?.accept204AsIdle) {
              return { outcome: "RECOVERED", userAdmitted, lastSeq: currentCursor };
            }
          }
        }
      } catch {
        // retry after backoff
      }

      if (attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      }
    }

    if (userAdmitted) {
      return { outcome: "PENDING_REMOTE", userAdmitted: true, lastSeq: currentCursor };
    }
    return { outcome: "UNRESOLVED", userAdmitted: false, lastSeq: currentCursor };
  }

  async function handleSendChat(e: React.FormEvent) {
    e.preventDefault();
    const msgText = chatInput.trim();
    if (!msgText || chatSending || pendingChatRecovery || chatSendGuardRef.current.isActive()) {
      return;
    }
    // Acquire synchronous send guard BEFORE awaiting dirty-file flushing so rapid double-clicks
    // or double-Enter presses during file save can never submit duplicate POSTs.
    await chatSendGuardRef.current.run(async () => {
      setChatSending(true);
      setChatError(null);
      try {
        const saved = await flushAllDirtyFiles();
        if (!saved) {
          setChatError("Failed to save your latest edits before sending to AI. Please retry.");
          return;
        }
        setStreamingText("");
        const baselineSeq = (session?.aiMessages ?? []).reduce((m, x) => Math.max(m, x.seq), 0);
        const clientRequestId = resolveRetryClientRequestId(
          restoredRetryRef.current,
          msgText,
          () =>
            typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
              ? crypto.randomUUID()
              : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
        );
        restoredRetryRef.current = null;
        setChatInput("");
        let sawAdmittedUser = false;

        const finalizeRecovery = (
          rec: Awaited<ReturnType<typeof recoverInterruptedChatTurn>>,
          fallbackErr: string
        ) => {
          if (rec.outcome === "RECOVERED") return;
          if (rec.outcome === "NOT_ADMITTED") {
            // Preserve the original clientRequestId so retrying an unchanged prompt after a
            // delayed pre-lease admission hits server-side idempotency instead of double-charging.
            restoredRetryRef.current = { text: msgText, clientRequestId };
            setChatInput(msgText);
            setChatError(fallbackErr);
            setStreamingText(null);
            return;
          }
          // Both PENDING_REMOTE (admitted) AND UNRESOLVED (network outage before confirmation)
          // stay pending in the background recovery loop until authoritative server evidence
          // confirms completion, failure, or non-admission — preventing duplicate charging.
          pendingChatTurnRef.current = {
            clientRequestId,
            baselineSeq,
            cursorSeq: rec.lastSeq,
            userAdmitted: rec.userAdmitted,
            ...(rec.userAdmitted ? {} : { draftText: msgText }),
            startedAt: Date.now(),
          };
          setPendingChatRecovery(true);
          setStreamingText(null);
          setChatError("Connection interrupted. Reconnecting to verify your AI request...");
        };

        try {
          const res = await fetch("/api/candidate/chat?stream=1", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream",
            },
            body: JSON.stringify({
              message: msgText,
              clientRequestId,
              activeFilePath: activeFile?.path ?? null,
              selectedCode: selectedCode || null,
              includeLastTestOutput: includeLastError,
              planMode,
            }),
          });
          if (!res.ok) {
            // Gateway/transient 5xx errors OR HTTP 409 active-turn conflicts (e.g. a delayed
            // original POST finally acquired the lease right before this unchanged retry) must
            // reconcile via targeted replay before deciding whether to restore the draft.
            if (res.status >= 500 || res.status === 408 || res.status === 409) {
              const data = res.status === 409 ? await res.json().catch(() => ({})) : {};
              const rec = await recoverInterruptedChatTurn(baselineSeq, {
                expectedClientRequestId: clientRequestId,
                alreadyAdmitted: sawAdmittedUser,
              });
              finalizeRecovery(
                rec,
                data.error || "AI assistant is temporarily unavailable. Please retry."
              );
              return;
            }
            const data = await res.json().catch(() => ({}));
            // Preserve the original clientRequestId whenever an unchanged draft is restored so
            // subsequent retries remain idempotent against delayed server admission.
            restoredRetryRef.current = { text: msgText, clientRequestId };
            setChatError(data.error || "AI assistant is temporarily unavailable.");
            setChatInput(msgText);
            setStreamingText(null);
            return;
          }
          if (!res.body) {
            throw new Error("Empty response stream");
          }
          const streamRes = await consumeSseChatStream(res.body, baselineSeq, clientRequestId, {
            onUserAdmitted: () => {
              sawAdmittedUser = true;
            },
          });
          if (streamRes.sawAdmittedUser) sawAdmittedUser = true;
          if (!streamRes.receivedTerminal) {
            const rec = await recoverInterruptedChatTurn(baselineSeq, {
              expectedClientRequestId: clientRequestId,
              alreadyAdmitted: sawAdmittedUser,
            });
            finalizeRecovery(rec, "Connection interrupted while streaming AI response.");
          }
        } catch {
          const rec = await recoverInterruptedChatTurn(baselineSeq, {
            expectedClientRequestId: clientRequestId,
            alreadyAdmitted: sawAdmittedUser,
          });
          finalizeRecovery(rec, "Connection interrupted while streaming AI response.");
        }
      } finally {
        setChatSending(false);
      }
    });
  }

  async function handleApplyCodeBlock(messageId: string, code: string) {
    if (submitting) return;
    if (activeFile?.readOnly) {
      setChatError(
        `Cannot apply code to read-only file "${activeFile.path}". Switch to an editable source file first.`
      );
      return;
    }
    const target = activeFile ?? Object.values(filesMap).find((f) => !f.readOnly);
    if (!target) return;
    if ((pendingApplyQueueRef.current.get(target.path)?.length ?? 0) >= 100) {
      setChatError(
        `Too many unsaved AI applies queued for "${target.path}". Wait for autosave to reconnect before applying another snippet.`
      );
      return;
    }

    const previousContent = target.content;
    setActivePath(target.path);
    setFilesMap((prev) => ({
      ...prev,
      [target.path]: { ...target, content: code },
    }));
    const oldTimer = saveTimersRef.current.get(target.path);
    if (oldTimer) {
      clearTimeout(oldTimer);
      saveTimersRef.current.delete(target.path);
    }
    const { rev, opSeq } = markDirty(target.path, code, "AI_APPLY");
    const clientApplyId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `apply-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const queue = pendingApplyQueueRef.current.get(target.path) ?? [];
    queue.push({
      clientApplyId,
      messageId,
      linesInserted: code.split("\n").length,
      rev,
      opSeq,
    });
    pendingApplyQueueRef.current.set(target.path, queue);
    setDiffBaselines((prev) => ({
      ...prev,
      [target.path]: { baseline: previousContent, messageId },
    }));
    setUndoApply({ path: target.path, previousContent });

    const ok = await persistFile(target.path, code, false, rev, "AI_APPLY", opSeq);
    if (!ok) {
      setChatError(
        `Could not save applied code to "${target.path}". Changes remain queued and will retry before running tests or submitting.`
      );
      return;
    }
  }

  async function logHunkReview(filePath: string, messageId: string, action: "KEEP" | "UNDO", count = 1) {
    await fetch("/api/candidate/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "AI_HUNK_REVIEWED",
        messageId,
        filePath,
        action,
        count,
      }),
    });
  }

  async function handleUndoApply() {
    if (submitting || !undoApply) return;
    const { path, previousContent } = undoApply;
    const activeDiff = diffBaselines[path];
    setFilesMap((prev) => ({
      ...prev,
      [path]: { ...prev[path], content: previousContent },
    }));
    const oldTimer = saveTimersRef.current.get(path);
    if (oldTimer) {
      clearTimeout(oldTimer);
      saveTimersRef.current.delete(path);
    }
    const { rev, opSeq } = markDirty(path, previousContent, "AI_UNDO");
    setUndoApply(null);
    setDiffBaselines((prev) => {
      const next = { ...prev };
      delete next[path];
      return next;
    });
    await persistFile(path, previousContent, false, rev, "AI_UNDO", opSeq);
    if (activeDiff) {
      await logHunkReview(path, activeDiff.messageId, "UNDO", 1);
    }
  }

  async function handleCreateFile(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    const cleaned = newFileName.trim().replace(/\\/g, "/");
    if (!cleaned) return;
    if (filesMap[cleaned]) {
      setError(`File "${cleaned}" already exists.`);
      return;
    }
    const prevChain = saveChainRef.current;
    const createChain = prevChain.then(async () => {
      try {
        const res = await fetch("/api/candidate/files", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: cleaned, content: "", createOnly: true }),
        });
        const data = await res.json();
        if (!res.ok) {
          setError(data.error || "Could not create file");
          return false;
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
        return true;
      } catch {
        setError("Could not create file");
        return false;
      }
    });
    saveChainRef.current = createChain.catch(() => false);
    await createChain;
  }

  async function handleSubmitInterview() {
    if (submitting) return;
    setError(null);
    // Freeze editor immediately while draining all dirty files and in-flight file writes
    setSubmitting(true);
    try {
      do {
        const allSaved = await flushAllDirtyFiles();
        if (!allSaved) {
          setError("Failed to save pending file changes before submission. Please retry.");
          return;
        }
      } while (dirtyContentsRef.current.size > 0);
      const res = await fetch("/api/candidate/submit", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setSession((prev) =>
          prev ? { ...prev, status: data.status, submittedAt: data.submittedAt } : prev
        );
      } else {
        setError(data.error || "Failed to submit interview.");
      }
    } catch {
      setError("Network error while submitting interview. Please retry.");
    } finally {
      setSubmitting(false);
    }
  }

  const latestRun = useMemo(() => session?.visibleRuns[0] ?? null, [session]);
  const latestFullRun = useMemo(
    () => session?.visibleRuns.find((r) => !r.testNameFilter) ?? null,
    [session]
  );
  const activeDiffEntry = activeFile ? diffBaselines[activeFile.path] ?? null : null;

  if (loading) {
    return (
      <div
        className="min-h-screen text-slate-200 flex items-center justify-center"
        style={{ backgroundColor: brand.ideSurfaceColor }}
      >
        <div className="flex items-center gap-3 text-sm">
          <Loader2 className="h-5 w-5 animate-spin" style={{ color: brand.primaryColor }} />
          Preparing your interview workspace...
        </div>
      </div>
    );
  }

  if (error && !session) {
    return (
      <div
        className="min-h-screen text-slate-100 flex items-center justify-center p-6"
        style={{ backgroundColor: brand.ideSurfaceColor }}
      >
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
      <div
        className="min-h-screen text-slate-100 flex items-center justify-center p-6"
        style={{ backgroundColor: brand.ideSurfaceColor }}
      >
        <div className="max-w-xl w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 space-y-6 shadow-2xl">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <BrandMark size="sm" />
              <span className="text-xs font-semibold text-slate-200">{brand.appName}</span>
            </div>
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
                You have access to a streaming AI assistant ({session.aiBudget.modelDisplayName})
                with <strong className="text-slate-200">{session.aiBudget.maxTurns} turns</strong>,
                Plan Mode, and inline diff review (Keep / Undo).
              </li>
              <li>
                Code snapshots, test executions, AI prompts/replies, diff review choices, and basic
                window/paste activity are recorded for automated evaluation and interviewer review.
                Your code, test outputs, and prompts are processed by the configured coding (
                {session.aiBudget.modelDisplayName}) and evaluation AI model providers.
              </li>
              <li>
                Your workspace auto-saves continuously; reloading this tab resumes your session.
              </li>
            </ul>
          </div>

          {error && (
            <div
              data-testid="lobby-error"
              className="rounded-xl bg-rose-950/60 border border-rose-800 px-3.5 py-2.5 text-xs text-rose-200"
            >
              {error}
            </div>
          )}

          <label className="flex items-start gap-3 cursor-pointer text-sm text-slate-300">
            <input
              type="checkbox"
              data-testid="consent-checkbox"
              checked={consentChecked}
              onChange={(e) => setConsentChecked(e.target.checked)}
              className="mt-1 h-4 w-4 rounded border-slate-600 bg-slate-800"
            />
            <span>
              I understand the interview rules and consent to code snapshots, test outputs, basic
              window/paste events, and AI assistant interactions (processed by the configured model
              provider) being recorded for evaluation.
            </span>
          </label>

          <button
            type="button"
            data-testid="start-interview-btn"
            disabled={!consentChecked || starting}
            onClick={handleStartInterview}
            style={{ backgroundColor: brand.primaryColor }}
            className="w-full rounded-xl hover:opacity-95 disabled:opacity-40 text-white font-medium py-3 px-4 text-sm transition cursor-pointer"
          >
            {starting ? "Starting Workspace..." : "Start Interview & Timer"}
          </button>
        </div>
      </div>
    );
  }

  // SUBMITTED / ENDED SCREEN
  if (session.status !== "ACTIVE") {
    return (
      <div
        className="min-h-screen text-slate-100 flex items-center justify-center p-6"
        style={{ backgroundColor: brand.ideSurfaceColor }}
      >
        <div
          data-testid="candidate-submitted-view"
          className="max-w-lg w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center space-y-4"
        >
          <CheckCircle2 className="h-12 w-12 text-emerald-400 mx-auto" />
          <h1 className="text-2xl font-semibold text-white">
            {session.endedByInterviewer ? "Interview Ended by Interviewer" : "Interview Submitted"}
          </h1>
          <p className="text-sm text-slate-400">
            Thank you, {session.candidateName}. Your workspace, test runs, and AI collaboration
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

  const paletteActions: PaletteAction[] = [
    {
      id: "run-tests",
      group: "Tests",
      label: "Run Visible Test Suite",
      onSelect: () => void handleRunTests(),
    },
    {
      id: "toggle-plan",
      group: "AI",
      label: planMode ? "Disable Plan Mode" : "Enable Plan Mode",
      onSelect: () => setPlanMode((p) => !p),
    },
    {
      id: "focus-chat",
      group: "AI",
      label: "Focus AI Assistant Input",
      onSelect: () => {
        const el = document.querySelector('[data-testid="ai-chat-input"]') as HTMLInputElement | null;
        el?.focus();
      },
    },
    {
      id: "toggle-problem-files",
      group: "View",
      label: leftTab === "problem" ? "Switch Sidebar to File Explorer" : "Switch Sidebar to Problem Brief",
      onSelect: () => setLeftTab((t) => (t === "problem" ? "files" : "problem")),
    },
    ...sortedFiles.map((f) => ({
      id: `open-file-${f.path}`,
      group: "File",
      label: `Open ${f.path}`,
      onSelect: () => setActivePath(f.path),
    })),
  ];

  return (
    <div
      className="h-screen flex flex-col text-slate-100 overflow-hidden"
      style={{ backgroundColor: brand.ideSurfaceColor }}
    >
      {/* Top IDE Bar */}
      <header className="h-12 shrink-0 bg-slate-900 border-b border-slate-800 px-4 flex items-center justify-between">
        <div className="flex items-center gap-3 min-w-0">
          <BrandMark size="sm" />
          <span className="font-semibold text-sm text-white truncate">{session.problem.title}</span>
          <span className="px-2 py-0.5 rounded bg-slate-800 text-[11px] font-mono text-indigo-300">
            {session.problem.language}
          </span>
          <span className="text-[11px] text-slate-400">
            {saveState === "saving" ? "Saving..." : saveState === "dirty" ? "Unsaved" : "Saved"}
          </span>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            title={leftCollapsed ? "Show Problem & Files Panel" : "Hide Problem & Files Panel"}
            onClick={() => setLeftCollapsed((c) => !c)}
            className="rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 p-1.5 transition cursor-pointer"
          >
            {leftCollapsed ? (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftClose className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            title={rightCollapsed ? "Show AI Assistant Panel" : "Hide AI Assistant Panel"}
            onClick={() => setRightCollapsed((c) => !c)}
            className="rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 p-1.5 transition cursor-pointer"
          >
            {rightCollapsed ? (
              <PanelRightOpen className="h-3.5 w-3.5" />
            ) : (
              <PanelRightClose className="h-3.5 w-3.5" />
            )}
          </button>
          <CommandPalette actions={paletteActions} dark />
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
            onClick={() => void handleRunTests()}
            style={{ backgroundColor: brand.accentColor }}
            className="inline-flex items-center gap-1.5 rounded-lg hover:opacity-95 disabled:opacity-50 text-white px-3 py-1.5 text-xs font-medium transition cursor-pointer"
          >
            {running && !runningFilter ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
            Run Visible Tests
          </button>

          <button
            type="button"
            data-testid="submit-interview-btn"
            disabled={submitting}
            onClick={() => setShowSubmitConfirm(true)}
            style={{ backgroundColor: brand.primaryColor }}
            className="inline-flex items-center gap-1.5 rounded-lg hover:opacity-95 disabled:opacity-50 text-white px-3 py-1.5 text-xs font-medium transition cursor-pointer"
          >
            {submitting ? "Submitting..." : "Submit Interview"}
          </button>
        </div>
      </header>

      {/* Live Revealed Phase / Follow-Up Banners */}
      {session.revealedPhases && session.revealedPhases.length > 0 && (
        <div
          data-testid="revealed-phase-banner"
          className="bg-emerald-500/15 border-b border-emerald-500/30 px-4 py-1.5 text-xs text-emerald-200 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 truncate">
            <Sparkles className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
            <span>
              <strong className="text-emerald-100">New Phase Unlocked:</strong>{" "}
              {session.revealedPhases[session.revealedPhases.length - 1].title}
            </span>
          </div>
          <button
            type="button"
            data-testid="open-revealed-phase-btn"
            onClick={() => {
              const latestPhase = session.revealedPhases![session.revealedPhases!.length - 1];
              if (latestPhase.filePaths[0]) setActivePath(latestPhase.filePaths[0]);
            }}
            className="rounded bg-emerald-600 hover:bg-emerald-500 text-white px-2 py-0.5 text-[11px] font-medium cursor-pointer shrink-0"
          >
            Open Brief
          </button>
        </div>
      )}

      {session.followUpPrompts.length > 0 && (
        <div
          data-testid="followup-banner"
          className="bg-amber-500/15 border-b border-amber-500/30 px-4 py-1.5 text-xs text-amber-200 flex items-center gap-2"
        >
          <Sparkles className="h-3.5 w-3.5 text-amber-400 shrink-0" />
          <div className="truncate">
            <strong className="text-amber-100">Interviewer Follow-Up:</strong>{" "}
            {session.followUpPrompts[session.followUpPrompts.length - 1].text}
          </div>
        </div>
      )}

      {/* Main 3-Pane Resizable Split */}
      <div className="flex-1 flex min-h-0">
        {/* Left Pane: Problem + Files */}
        {!leftCollapsed && (
          <>
            <aside
              style={{ width: `${leftWidth}px` }}
              className="shrink-0 border-r border-slate-800 bg-slate-900/60 flex flex-col min-h-0"
            >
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
                <div className="flex-1 overflow-y-auto p-4 text-slate-300">
                  <MarkdownContent content={session.problem.descriptionMd} variant="dark" />
                  {session.followUpPrompts.length > 0 && (
                    <div className="mt-4 pt-3 border-t border-slate-800 space-y-2 text-xs">
                      <div className="font-semibold text-amber-300">Follow-up Requirements</div>
                      {session.followUpPrompts.map((f) => (
                        <div
                          key={f.id}
                          className="rounded bg-amber-500/10 border border-amber-500/20 p-2 text-amber-100"
                        >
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
                  <span className="flex items-center gap-1">
                    {diffBaselines[f.path] && (
                      <Sparkles className="h-3 w-3 text-indigo-400" />
                    )}
                    {f.readOnly && <span className="text-[10px] text-slate-500">RO</span>}
                  </span>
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
        <div
          data-testid="resize-left-pane"
          onPointerDown={(e) => startPaneResize("left", e)}
          className="w-1 shrink-0 cursor-col-resize bg-slate-800/40 hover:bg-indigo-500/70 transition-colors"
          title="Drag to resize Problem/Files panel"
        />
        </>
        )}

        {/* Center Pane: File Tabs + Editor + Test Output Console */}
        <section className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="h-9 shrink-0 bg-slate-900 border-b border-slate-800 px-2 flex items-center gap-1 overflow-x-auto">
            {sortedFiles.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => setActivePath(f.path)}
                className={`px-3 py-1 rounded text-xs font-mono transition cursor-pointer flex items-center gap-1.5 ${
                  activePath === f.path
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {f.path}
                {diffBaselines[f.path] && (
                  <span className="h-1.5 w-1.5 rounded-full bg-indigo-400" />
                )}
              </button>
            ))}
          </div>

          {error && (
            <div
              data-testid="workspace-error-banner"
              className="bg-rose-500/15 border-b border-rose-500/30 px-4 py-1.5 text-xs text-rose-200 flex items-center justify-between gap-2"
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setError(null)}
                className="text-[11px] underline text-rose-100 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {phaseNotice && (
            <div
              data-testid="phase-conflict-banner"
              className="bg-amber-500/15 border-b border-amber-500/30 px-4 py-1.5 text-xs text-amber-200 flex items-center justify-between gap-2"
            >
              <span>{phaseNotice}</span>
              <button
                type="button"
                onClick={() => setPhaseNotice(null)}
                className="text-[11px] underline text-amber-100 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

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
                filePath={activeFile.path}
                value={activeFile.content}
                language={activeFile.path.endsWith(".md") ? "markdown" : session.problem.language}
                readOnly={activeFile.readOnly || submitting}
                diffBaseline={activeDiffEntry?.baseline ?? null}
                onChange={handleCodeChange}
                onSelectionChange={setSelectedCode}
                onKeepHunk={(_hunkId, nextBaseline) => {
                  setUndoApply((prev) => (prev && prev.path === activeFile.path ? null : prev));
                  if (activeDiffEntry) {
                    void logHunkReview(activeFile.path, activeDiffEntry.messageId, "KEEP", 1);
                    setDiffBaselines((prev) => {
                      if (nextBaseline === activeFile.content) {
                        const next = { ...prev };
                        delete next[activeFile.path];
                        return next;
                      }
                      return {
                        ...prev,
                        [activeFile.path]: { ...activeDiffEntry, baseline: nextBaseline },
                      };
                    });
                  }
                }}
                onUndoHunk={(nextContent) => {
                  if (submitting) return;
                  setUndoApply((prev) => (prev && prev.path === activeFile.path ? null : prev));
                  applyProgrammaticFileUpdate(activeFile.path, nextContent, "AI_UNDO");
                  if (activeDiffEntry) {
                    void logHunkReview(activeFile.path, activeDiffEntry.messageId, "UNDO", 1);
                    if (nextContent === activeDiffEntry.baseline) {
                      setDiffBaselines((prev) => {
                        const next = { ...prev };
                        delete next[activeFile.path];
                        return next;
                      });
                    }
                  }
                }}
                onKeepAllHunks={(count) => {
                  if (activeDiffEntry) {
                    void logHunkReview(activeFile.path, activeDiffEntry.messageId, "KEEP", count);
                  }
                  setUndoApply((prev) => (prev && prev.path === activeFile.path ? null : prev));
                  setDiffBaselines((prev) => {
                    const next = { ...prev };
                    delete next[activeFile.path];
                    return next;
                  });
                }}
                onUndoAllHunks={(restored, count) => {
                  if (submitting) return;
                  setUndoApply((prev) => (prev && prev.path === activeFile.path ? null : prev));
                  applyProgrammaticFileUpdate(activeFile.path, restored, "AI_UNDO");
                  if (activeDiffEntry) {
                    void logHunkReview(activeFile.path, activeDiffEntry.messageId, "UNDO", count);
                  }
                  setDiffBaselines((prev) => {
                    const next = { ...prev };
                    delete next[activeFile.path];
                    return next;
                  });
                }}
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

          {/* Horizontal Resize Handle for Test Drawer */}
          <div
            data-testid="resize-test-drawer"
            onPointerDown={(e) => startPaneResize("drawer", e)}
            className="h-1 shrink-0 cursor-row-resize bg-slate-800/50 hover:bg-indigo-500/70 transition-colors"
            title="Drag to resize Test Runner drawer"
          />

          {/* Bottom Test Output Drawer (with Per-Test Single Run!) */}
          <div
            style={{ height: `${drawerHeight}px` }}
            className="shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col"
          >
            <div className="h-8 px-3 border-b border-slate-800 flex items-center justify-between text-xs bg-slate-900/80">
              <span className="flex items-center gap-1.5 font-medium text-slate-300">
                <Terminal className="h-3.5 w-3.5 text-emerald-400" />
                Visible Test Runner
                {latestRun?.testNameFilter && (
                  <span
                    className="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 font-mono text-[10px]"
                    title={latestRun.testNameFilter}
                  >
                    single test: {formatDisplayTestName(latestRun.testNameFilter).label}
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
                  Click &quot;Run Visible Tests&quot; to run the visible test suite, or click Run next to any individual test case.
                </div>
              ) : (
                <>
                  {latestRun.totalCount > latestRun.testCases.length && (
                    <div className="rounded bg-amber-950/40 border border-amber-800/60 px-2.5 py-1.5 text-[11px] font-sans text-amber-200">
                      Showing {latestRun.testCases.length} of {latestRun.totalCount} test cases
                      (failing cases prioritized;{" "}
                      {latestRun.totalCount - latestRun.testCases.length} additional case(s) omitted
                      due to the 768 KiB structured output budget).
                    </div>
                  )}
                  {latestRun.testCases.length > 0 && (
                    <div className="grid grid-cols-1 gap-1">
                      {latestRun.testCases.map((tc, idx) => {
                        const display = formatDisplayTestName(tc.name);
                        return (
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
                                <div className="text-slate-200 truncate" title={tc.name}>
                                  {display.label}
                                  {display.context && (
                                    <span className="ml-2 text-[10px] text-slate-500">
                                      {display.context}
                                    </span>
                                  )}
                                </div>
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
                              onClick={() => void handleRunTests(tc.name)}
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
                        );
                      })}
                    </div>
                  )}
                  {latestRun.stdout && (
                    <pre
                      data-testid="test-run-stdout"
                      className="text-slate-300 whitespace-pre-wrap bg-slate-900/80 p-2 rounded border border-slate-800 max-h-40 overflow-y-auto"
                    >
                      {latestRun.stdout}
                    </pre>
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

        {/* Right Pane: Streaming AI Assistant Sidebar */}
        {!rightCollapsed && (
          <>
            <div
              data-testid="resize-right-pane"
              onPointerDown={(e) => startPaneResize("right", e)}
              className="w-1 shrink-0 cursor-col-resize bg-slate-800/40 hover:bg-indigo-500/70 transition-colors"
              title="Drag to resize AI Assistant panel"
            />
            <aside
              style={{ width: `${rightWidth}px` }}
              className="shrink-0 border-l border-slate-800 bg-slate-900/80 flex flex-col min-h-0"
            >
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

          {compactedBanner && (
            <div className="px-3 py-1.5 bg-sky-500/15 border-b border-sky-500/30 text-[11px] text-sky-200">
              Earlier conversation history was automatically compacted to stay within context budget.
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-3 space-y-3" data-testid="ai-chat-feed">
            {session.aiMessages.length === 0 && streamingText === null && (
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs text-slate-400 space-y-1.5">
                <div className="font-medium text-slate-200">Collaborate with AI</div>
                <p>
                  AI sees your visible file tree and active file (
                  <code className="text-indigo-300">{activeFile?.path || "none"}</code>). Toggle{" "}
                  <strong className="text-slate-200">Plan Mode</strong> to outline architecture
                  before editing code.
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
                  <span className="flex items-center gap-1.5">
                    {msg.role === "USER" ? "You" : "AI Assistant"}
                    {msg.planMode && (
                      <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 normal-case">
                        Plan
                      </span>
                    )}
                  </span>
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
                          {renderTextWithFileLinks(part.text.trim(), knownFilePaths, (p) =>
                            setActivePath(p)
                          )}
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
                              style={{ backgroundColor: brand.primaryColor }}
                              className="inline-flex items-center gap-1 rounded hover:opacity-95 text-white px-2 py-0.5 font-medium transition cursor-pointer"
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

            {streamingText !== null && (
              <div
                data-testid="ai-streaming-bubble"
                className="rounded-xl p-3 text-xs leading-relaxed bg-slate-950 border border-indigo-500/40 text-slate-200 mr-2"
              >
                <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-indigo-300 mb-1.5">
                  <Loader2 className="h-3 w-3 animate-spin" /> AI Streaming...
                </div>
                <div className="whitespace-pre-wrap">{streamingText || "Thinking..."}</div>
              </div>
            )}
          </div>

          <form onSubmit={handleSendChat} className="p-3 border-t border-slate-800 bg-slate-900 space-y-2">
            {chatError && (
              <div
                data-testid="ai-chat-error"
                className="text-[11px] text-amber-200 bg-amber-950/60 border border-amber-800 rounded p-2"
              >
                {chatError}
              </div>
            )}
            <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
              <label className="flex items-center gap-1.5 cursor-pointer truncate">
                <input
                  type="checkbox"
                  checked={includeLastError}
                  onChange={(e) => setIncludeLastError(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-800"
                />
                <span className="truncate">File ({activeFile?.path || "none"}) + tests</span>
              </label>

              <button
                type="button"
                data-testid="plan-mode-toggle"
                onClick={() => setPlanMode((p) => !p)}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium transition cursor-pointer shrink-0 ${
                  planMode
                    ? "bg-sky-500/20 border-sky-400 text-sky-200"
                    : "bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-200"
                }`}
              >
                <Compass className="h-3 w-3" />
                {planMode ? "Plan Mode: ON" : "Plan Mode"}
              </button>
            </div>
            <div className="flex gap-2">
              <input
                data-testid="ai-chat-input"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                disabled={chatSending || pendingChatRecovery || session.aiBudget.turnsRemaining <= 0}
                placeholder={
                  pendingChatRecovery
                    ? "Reconnecting to in-progress AI response..."
                    : planMode
                      ? "Ask AI to outline a plan before editing code..."
                      : "Ask AI to help debug or design..."
                }
                className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="submit"
                data-testid="ai-chat-send"
                disabled={
                  chatSending ||
                  pendingChatRecovery ||
                  !chatInput.trim() ||
                  session.aiBudget.turnsRemaining <= 0
                }
                style={{ backgroundColor: brand.primaryColor }}
                className="rounded-lg hover:opacity-95 disabled:opacity-40 text-white px-3 py-2 transition cursor-pointer"
              >
                {chatSending || pendingChatRecovery ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
              </button>
            </div>
          </form>
        </aside>
          </>
        )}
      </div>

      {/* Submit Confirmation Modal (prevents accidental hand-in) */}
      {showSubmitConfirm && (
        <div
          data-testid="submit-confirm-modal"
          className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="max-w-md w-full bg-slate-900 border border-slate-700 rounded-2xl p-6 space-y-4 shadow-2xl">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="h-5 w-5 text-indigo-400 shrink-0" />
              <h2 className="text-base font-semibold text-white">Submit Interview?</h2>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Submitting freezes your workspace and triggers automated evaluation against visible and hidden tests. You will not be able to edit files afterward unless the interviewer resumes the session.
            </p>
            <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 space-y-1.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Time Remaining</span>
                <span className="font-mono text-slate-100">{formatClock(remainingSec)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Workspace Save State</span>
                <span className="font-mono text-emerald-400">
                  {saveState === "saved" ? "All changes saved" : "Pending changes will flush before submit"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Latest Full Visible Suite</span>
                <span
                  className={`font-mono ${
                    latestFullRun?.status === "PASSED" ? "text-emerald-400" : "text-amber-300"
                  }`}
                >
                  {latestFullRun
                    ? `${latestFullRun.status} (${latestFullRun.passedCount}/${latestFullRun.totalCount})`
                    : latestRun
                      ? "Single-test run only (full suite not run yet)"
                      : "Not run yet"}
                </span>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                data-testid="cancel-submit-btn"
                disabled={submitting}
                onClick={() => setShowSubmitConfirm(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 px-3.5 py-2 text-xs font-medium cursor-pointer"
              >
                Keep Editing
              </button>
              <button
                type="button"
                data-testid="confirm-submit-btn"
                disabled={submitting}
                onClick={() => {
                  setShowSubmitConfirm(false);
                  void handleSubmitInterview();
                }}
                style={{ backgroundColor: brand.primaryColor }}
                className="rounded-lg hover:opacity-95 disabled:opacity-50 text-white px-4 py-2 text-xs font-medium cursor-pointer"
              >
                {submitting ? "Submitting..." : "Confirm & Submit"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
