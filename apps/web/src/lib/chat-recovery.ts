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
