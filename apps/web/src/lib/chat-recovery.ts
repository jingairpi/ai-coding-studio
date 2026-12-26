export interface MinimalChatMsg {
  id: string;
  seq: number;
  role: string;
  clientRequestId?: string | null;
}

export type TargetedTurnStatus<T extends MinimalChatMsg> =
  | { status: "NOT_FOUND" }
  | { status: "PENDING"; userMessage: T }
  | { status: "COMPLETED"; userMessage: T; assistantMessage: T }
  | { status: "SUPERSEDED_FAILED"; userMessage: T; nextUserMessage: T };

/**
 * Inspects persisted chat messages in sequence order to determine the exact status of a
 * targeted user prompt (`clientRequestId`). Strictly enforces USER->ASSISTANT pairing:
 * an intervening USER message after the target USER without an ASSISTANT in between
 * definitively marks the target turn as SUPERSEDED_FAILED and NEVER attributes a later
 * turn's ASSISTANT reply to the failed prompt.
 */
export function inspectTargetedTurnStatus<T extends MinimalChatMsg>(
  messages: ReadonlyArray<T>,
  clientRequestId: string
): TargetedTurnStatus<T> {
  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  const idx = sorted.findIndex(
    (m) => m.role === "USER" && m.clientRequestId === clientRequestId
  );
  if (idx === -1) {
    return { status: "NOT_FOUND" };
  }
  const userMessage = sorted[idx];
  for (let i = idx + 1; i < sorted.length; i += 1) {
    const candidate = sorted[i];
    if (candidate.role === "ASSISTANT") {
      return { status: "COMPLETED", userMessage, assistantMessage: candidate };
    }
    if (candidate.role === "USER") {
      return { status: "SUPERSEDED_FAILED", userMessage, nextUserMessage: candidate };
    }
  }
  return { status: "PENDING", userMessage };
}

export interface PendingChatTurnState {
  clientRequestId?: string;
  /** Immutable starting sequence when recovery began; never overwritten by cursor updates. */
  baselineSeq: number;
  /** Advancing sequence cursor passed to `?replay=1&afterSeq=...`. */
  cursorSeq: number;
  userAdmitted: boolean;
  /** Original prompt text retained ONLY until admission is confirmed or non-admission restores it. */
  draftText?: string;
  startedAt: number;
}

export type PendingHydrationDecision =
  | { action: "RESOLVED_COMPLETED"; nextCursorSeq: number; userAdmitted: true; resetConsecutive204?: boolean }
  | { action: "RESOLVED_FAILED"; nextCursorSeq: number; userAdmitted: true; resetConsecutive204?: boolean }
  | { action: "RESOLVED_NOT_ADMITTED"; nextCursorSeq: number; userAdmitted: false; resetConsecutive204?: boolean }
  | { action: "RESOLVED_IDLE"; nextCursorSeq: number; userAdmitted: boolean; resetConsecutive204?: boolean }
  | { action: "KEEP_WAITING"; nextCursorSeq: number; userAdmitted: boolean; resetConsecutive204?: boolean };

/**
 * Pure state-transition decision for persistent chat recovery upon receiving an authoritative
 * session hydration snapshot. Compares generic reload completion against immutable `baselineSeq`
 * (never the advancing `cursorSeq`), confirms non-admission only after two consecutive 204s,
 * and invalidates prior pre-admission 204s whenever a newly observed PENDING USER arrives.
 */
export function evaluatePendingChatHydration(
  pending: Pick<PendingChatTurnState, "clientRequestId" | "baselineSeq" | "cursorSeq" | "userAdmitted">,
  messages: ReadonlyArray<MinimalChatMsg>,
  got204: boolean,
  consecutive204: number
): PendingHydrationDecision {
  const nextCursorSeq = messages.reduce((m, x) => Math.max(m, x.seq), pending.cursorSeq);

  if (pending.clientRequestId) {
    const turnStatus = inspectTargetedTurnStatus(messages, pending.clientRequestId);
    if (turnStatus.status === "COMPLETED") {
      return { action: "RESOLVED_COMPLETED", nextCursorSeq, userAdmitted: true };
    }
    if (turnStatus.status === "SUPERSEDED_FAILED") {
      return { action: "RESOLVED_FAILED", nextCursorSeq, userAdmitted: true };
    }
    if (turnStatus.status === "PENDING") {
      // If USER was NOT previously known to be admitted, prior 204 responses occurred BEFORE
      // delayed admission completed — invalidate them and keep waiting for the live turn!
      if (!pending.userAdmitted) {
        return {
          action: "KEEP_WAITING",
          nextCursorSeq,
          userAdmitted: true,
          resetConsecutive204: true,
        };
      }
      if (got204 && consecutive204 >= 2) {
        return { action: "RESOLVED_FAILED", nextCursorSeq, userAdmitted: true };
      }
      return { action: "KEEP_WAITING", nextCursorSeq, userAdmitted: true };
    }
    // NOT_FOUND
    if (!pending.userAdmitted && got204 && consecutive204 >= 2) {
      return { action: "RESOLVED_NOT_ADMITTED", nextCursorSeq, userAdmitted: false };
    }
    return { action: "KEEP_WAITING", nextCursorSeq, userAdmitted: pending.userAdmitted };
  }

  // Generic reload (no clientRequestId): compare against immutable baselineSeq!
  const sawUser =
    pending.userAdmitted ||
    messages.some((m) => m.role === "USER" && m.seq > pending.baselineSeq);
  const hasCommittedReply = messages.some(
    (m) => m.role === "ASSISTANT" && m.seq > pending.baselineSeq
  );
  if (hasCommittedReply) {
    return { action: "RESOLVED_COMPLETED", nextCursorSeq, userAdmitted: true };
  }
  if (got204 && consecutive204 >= 2) {
    return { action: "RESOLVED_IDLE", nextCursorSeq, userAdmitted: sawUser };
  }
  return { action: "KEEP_WAITING", nextCursorSeq, userAdmitted: sawUser };
}

/**
 * Reuses the original `clientRequestId` when the candidate retries an unchanged restored draft
 * after an ambiguous failure/504/204 sequence so delayed server-side admission + retry can
 * never double-charge the same prompt.
 */
export function resolveRetryClientRequestId(
  restored: { text: string; clientRequestId: string } | null,
  trimmedMessage: string,
  generateId: () => string
): string {
  if (restored && restored.text === trimmedMessage) {
    return restored.clientRequestId;
  }
  return generateId();
}

/**
 * Synchronous single-flight async guard.
 * Acquires the lock synchronously BEFORE any awaited work (such as flushing dirty files)
 * so rapid double-clicks or double-Enter presses can never start concurrent sends.
 */
export function createAsyncSingleFlightGuard() {
  let active = false;
  return {
    isActive: () => active,
    async run<T>(fn: () => Promise<T>): Promise<{ ran: boolean; result?: T }> {
      if (active) return { ran: false };
      active = true;
      try {
        const result = await fn();
        return { ran: true, result };
      } finally {
        active = false;
      }
    },
  };
}

export type ReconcileOutcome = "ok" | "auth_error" | "retryable_error";

export interface CoalescedReconciler {
  /** Schedule a reconciliation pass. Never cancels an in-flight pass; coalesces concurrent triggers into one follow-up pass. */
  trigger: () => Promise<void>;
  /** True when a reconciliation has been requested and not yet succeeded cleanly with no newer triggers. */
  hasPending: () => boolean;
  /** True while a reconciliation pass is currently running. */
  isRunning: () => boolean;
  /** Permanently stops scheduling further passes (called on effect cleanup). */
  dispose: () => void;
}

/**
 * Single-flight coalesced reconciler.
 * Prevents heartbeats or SSE reconnect bursts under high latency from invalidating
 * an in-flight refresh that would otherwise succeed, while still guaranteeing a
 * follow-up pass whenever new events arrive during the slow request.
 */
export function createCoalescedReconciler(
  fetchAndApply: () => Promise<ReconcileOutcome>,
  options?: {
    backoffsMs?: ReadonlyArray<number>;
    sleep?: (ms: number) => Promise<void>;
  }
): CoalescedReconciler {
  const backoffs = options?.backoffsMs ?? [500, 1200, 2500, 5000];
  const sleep =
    options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let inFlight: Promise<void> | null = null;
  let dirty = false;
  let disposed = false;

  const runLoop = async () => {
    let consecutiveFailures = 0;
    try {
      while (!disposed && dirty) {
        dirty = false;
        let outcome: ReconcileOutcome;
        try {
          outcome = await fetchAndApply();
        } catch {
          outcome = "retryable_error";
        }
        if (disposed || outcome === "auth_error") {
          dirty = false;
          return;
        }
        if (outcome === "ok") {
          consecutiveFailures = 0;
          // If a newer trigger arrived while this fetch was in flight, `dirty` is now true
          // and the while loop will immediately run one fresh pass.
          continue;
        }
        // Retryable failure: keep `dirty = true` so callers know reconciliation is still pending.
        dirty = true;
        if (consecutiveFailures >= backoffs.length) {
          // Stop tight burst; periodic fallback or reconnect will re-trigger while `dirty` stays true.
          return;
        }
        const delayMs = backoffs[consecutiveFailures];
        consecutiveFailures += 1;
        await sleep(delayMs);
      }
    } finally {
      inFlight = null;
    }
  };

  return {
    trigger() {
      if (disposed) return Promise.resolve();
      dirty = true;
      if (!inFlight) {
        inFlight = runLoop();
      }
      return inFlight;
    },
    hasPending() {
      return dirty;
    },
    isRunning() {
      return inFlight !== null;
    },
    dispose() {
      disposed = true;
      dirty = false;
    },
  };
}
