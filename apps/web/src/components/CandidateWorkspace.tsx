"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Clock,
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
  Undo2,
} from "lucide-react";
import {
  createAsyncSingleFlightGuard,
  createCoalescedReconciler,
  evaluatePendingChatHydration,
  inspectTargetedTurnStatus,
  resolveRetryClientRequestId,
  type CoalescedReconciler,
  type PendingChatTurnState,
} from "@/lib/chat-recovery";
import { BrandMark, useBrand } from "./BrandProvider";
import { CodeEditor } from "./CodeEditor";
import { CommandPalette, type PaletteAction } from "./CommandPalette";
import { MarkdownContent } from "./MarkdownContent";
import { AiAssistantPane } from "./candidate/AiAssistantPane";
import { CandidateCompletedView } from "./candidate/CandidateCompletedView";
import { CandidateLobbyView } from "./candidate/CandidateLobbyView";
import { SubmitConfirmModal } from "./candidate/SubmitConfirmModal";
import { TestResultsPane } from "./candidate/TestResultsPane";
import {
  formatClock,
  type CandidateChatMsg,
  type CandidateFile,
  type CandidateRun,
  type CandidateSessionDTO,
} from "./candidate/types";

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
  const dirtyContentsRef = useRef<Map<string, { content: string; rev: number }>>(new Map());
  const saveChainsRef = useRef<Map<string, Promise<boolean>>>(new Map());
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

  const markDirty = useCallback((path: string, content: string): number => {
    const rev = (fileRevisionRef.current.get(path) ?? 0) + 1;
    fileRevisionRef.current.set(path, rev);
    dirtyContentsRef.current.set(path, { content, rev });
    return rev;
  }, []);

  const persistFile = useCallback(
    (path: string, content: string, createSnapshot = false, expectedRev?: number): Promise<boolean> => {
      const targetRev = expectedRev ?? fileRevisionRef.current.get(path) ?? 0;
      const prevChain = saveChainsRef.current.get(path) ?? Promise.resolve(true);
      const nextChain = prevChain.then(async () => {
        setSaveState("saving");
        try {
          const res = await fetch("/api/candidate/files", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path, content, createSnapshot }),
          });
          if (res.ok) {
            if (dirtyContentsRef.current.get(path)?.rev === targetRev) {
              dirtyContentsRef.current.delete(path);
            }
            setSaveState(dirtyContentsRef.current.size === 0 ? "saved" : "dirty");
            return true;
          }
          if ((fileRevisionRef.current.get(path) ?? 0) === targetRev) {
            dirtyContentsRef.current.set(path, { content, rev: targetRev });
          }
          setSaveState("dirty");
          return false;
        } catch {
          if ((fileRevisionRef.current.get(path) ?? 0) === targetRev) {
            dirtyContentsRef.current.set(path, { content, rev: targetRev });
          }
          setSaveState("dirty");
          return false;
        }
      });
      const tracked = nextChain.finally(() => {
        if (saveChainsRef.current.get(path) === tracked) {
          saveChainsRef.current.delete(path);
        }
      });
      saveChainsRef.current.set(path, tracked);
      return tracked;
    },
    []
  );

  const flushAllDirtyFiles = useCallback(async (): Promise<boolean> => {
    for (const timer of saveTimersRef.current.values()) {
      clearTimeout(timer);
    }
    saveTimersRef.current.clear();

    const entries = Array.from(dirtyContentsRef.current.entries());
    for (const [path, entry] of entries) {
      void persistFile(path, entry.content, false, entry.rev);
    }

    const inFlight = Array.from(saveChainsRef.current.values());
    if (inFlight.length === 0) return true;
    const results = await Promise.all(inFlight);
    return results.every(Boolean);
  }, [persistFile]);

  function handleCodeChange(newContent: string) {
    if (!activeFile || activeFile.readOnly || submitting) return;
    const targetPath = activeFile.path;
    // Invalidate whole-file Undo Apply if the candidate manually edits that file
    setUndoApply((prev) => (prev && prev.path === targetPath ? null : prev));
    setFilesMap((prev) => ({
      ...prev,
      [targetPath]: { ...prev[targetPath], content: newContent },
    }));
    const rev = markDirty(targetPath, newContent);
    setSaveState("dirty");
    const existingTimer = saveTimersRef.current.get(targetPath);
    if (existingTimer) clearTimeout(existingTimer);
    saveTimersRef.current.set(
      targetPath,
      setTimeout(() => {
        saveTimersRef.current.delete(targetPath);
        const now = Date.now();
        const shouldSnapshot = now - lastPeriodicSnapshotAtRef.current >= 60_000;
        if (shouldSnapshot) lastPeriodicSnapshotAtRef.current = now;
        void persistFile(targetPath, newContent, shouldSnapshot, rev);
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

  async function handleRunTests(testNameFilter?: string) {
    if (running) return;
    const saved = await flushAllDirtyFiles();
    if (!saved) {
      setError("Failed to save pending file edits before running tests. Please retry.");
      return;
    }
    setRunning(true);
    setRunningFilter(testNameFilter ?? null);
    try {
      const res = await fetch("/api/candidate/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(testNameFilter ? { testNameFilter } : {}),
      });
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
    const rev = markDirty(target.path, code);
    setDiffBaselines((prev) => ({
      ...prev,
      [target.path]: { baseline: previousContent, messageId },
    }));
    setUndoApply({ path: target.path, previousContent });

    const ok = await persistFile(target.path, code, false, rev);
    if (!ok) {
      setChatError(`Could not save applied code to "${target.path}".`);
      return;
    }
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
    const rev = markDirty(path, previousContent);
    setUndoApply(null);
    setDiffBaselines((prev) => {
      const next = { ...prev };
      delete next[path];
      return next;
    });
    await persistFile(path, previousContent, false, rev);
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
    const prevChain = saveChainsRef.current.get(cleaned) ?? Promise.resolve(true);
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
    const tracked = createChain.finally(() => {
      if (saveChainsRef.current.get(cleaned) === tracked) {
        saveChainsRef.current.delete(cleaned);
      }
    });
    saveChainsRef.current.set(cleaned, tracked);
    await tracked;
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
      } while (dirtyContentsRef.current.size > 0 || saveChainsRef.current.size > 0);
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
      <CandidateLobbyView
        brand={brand}
        session={session}
        consentChecked={consentChecked}
        starting={starting}
        onConsentChange={setConsentChecked}
        onStart={handleStartInterview}
      />
    );
  }

  // SUBMITTED / ENDED SCREEN
  if (session.status !== "ACTIVE") {
    return <CandidateCompletedView brand={brand} session={session} />;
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
                  handleCodeChange(nextContent);
                  const t = saveTimersRef.current.get(activeFile.path);
                  if (t) {
                    clearTimeout(t);
                    saveTimersRef.current.delete(activeFile.path);
                  }
                  void persistFile(activeFile.path, nextContent, false);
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
                  handleCodeChange(restored);
                  const t = saveTimersRef.current.get(activeFile.path);
                  if (t) {
                    clearTimeout(t);
                    saveTimersRef.current.delete(activeFile.path);
                  }
                  void persistFile(activeFile.path, restored, false);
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
          <TestResultsPane
            drawerHeight={drawerHeight}
            latestRun={latestRun}
            running={running}
            runningFilter={runningFilter}
            onRunSingleTest={(name) => void handleRunTests(name)}
          />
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
            <AiAssistantPane
              brand={brand}
              rightWidth={rightWidth}
              aiBudget={session.aiBudget}
              messages={session.aiMessages}
              activeFile={activeFile}
              knownFilePaths={knownFilePaths}
              compactedBanner={compactedBanner}
              streamingText={streamingText}
              chatError={chatError}
              includeLastError={includeLastError}
              planMode={planMode}
              chatInput={chatInput}
              chatSending={chatSending}
              pendingChatRecovery={pendingChatRecovery}
              onSelectFile={setActivePath}
              onApplyCodeBlock={handleApplyCodeBlock}
              onIncludeLastErrorChange={setIncludeLastError}
              onTogglePlanMode={() => setPlanMode((p) => !p)}
              onChatInputChange={setChatInput}
              onSendChat={handleSendChat}
            />
          </>
        )}
      </div>

      {/* Submit Confirmation Modal (prevents accidental hand-in) */}
      {showSubmitConfirm && (
        <SubmitConfirmModal
          brand={brand}
          remainingSec={remainingSec}
          saveState={saveState}
          latestRun={latestRun}
          submitting={submitting}
          onCancel={() => setShowSubmitConfirm(false)}
          onConfirm={() => {
            setShowSubmitConfirm(false);
            void handleSubmitInterview();
          }}
        />
      )}
    </div>
  );
}
