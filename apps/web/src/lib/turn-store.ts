import crypto from "node:crypto";
import { EventEmitter } from "node:events";

export interface ActiveTurnState {
  turnId: string;
  turnToken: string;
  sessionId: string;
  userMessageId: string;
  userMessage?: {
    id: string;
    seq: number;
    role: string;
    content: string;
    planMode: boolean;
    clientRequestId?: string | null;
    appliedCount: number;
    hunksKept: number;
    hunksUndone: number;
    createdAt: string;
  };
  accumulated: string;
  done: boolean;
  error?: string;
  assistantMessage?: {
    id: string;
    seq: number;
    role: string;
    content: string;
    planMode: boolean;
    appliedCount: number;
    hunksKept: number;
    hunksUndone: number;
    createdAt: string;
  };
  budget?: {
    turnsUsed: number;
    turnsRemaining: number;
    tokensUsed: number;
    tokensRemaining: number;
  };
  compactedHistory?: boolean;
  emitter: EventEmitter;
}

const globalForTurns = globalThis as unknown as {
  __aisActiveTurns?: Map<string, ActiveTurnState>;
  __aisInFlightLocks?: Map<string, string>;
};

function getTurnMap(): Map<string, ActiveTurnState> {
  if (!globalForTurns.__aisActiveTurns) {
    globalForTurns.__aisActiveTurns = new Map();
  }
  return globalForTurns.__aisActiveTurns;
}

function getLockMap(): Map<string, string> {
  if (!globalForTurns.__aisInFlightLocks) {
    globalForTurns.__aisInFlightLocks = new Map();
  }
  return globalForTurns.__aisInFlightLocks;
}

/**
 * Synchronously claims the single-in-flight-turn mutex for `sessionId` BEFORE any async I/O.
 * Returns a lock token if acquired, or `null` if another turn is already active.
 */
export function tryAcquireInFlightSlot(sessionId: string): string | null {
  const locks = getLockMap();
  if (locks.has(sessionId) || hasInFlightTurn(sessionId)) {
    return null;
  }
  const token = crypto.randomUUID();
  locks.set(sessionId, token);
  return token;
}

export function releaseInFlightSlot(sessionId: string, token: string): void {
  const locks = getLockMap();
  if (locks.get(sessionId) === token) {
    locks.delete(sessionId);
  }
}

export function hasInFlightTurn(sessionId: string): boolean {
  const current = getTurnMap().get(sessionId);
  return Boolean(current && !current.done);
}

export function startActiveTurn(
  sessionId: string,
  userMessageId: string,
  turnToken: string = "",
  userMessage?: ActiveTurnState["userMessage"]
): ActiveTurnState {
  const state: ActiveTurnState = {
    turnId: crypto.randomUUID(),
    turnToken,
    sessionId,
    userMessageId,
    userMessage,
    accumulated: "",
    done: false,
    emitter: new EventEmitter(),
  };
  state.emitter.setMaxListeners(20);
  getTurnMap().set(sessionId, state);
  return state;
}

export function getActiveTurn(sessionId: string): ActiveTurnState | undefined {
  return getTurnMap().get(sessionId);
}

export function pushTurnDelta(sessionId: string, delta: string): void {
  const turn = getTurnMap().get(sessionId);
  if (!turn || turn.done) return;
  turn.accumulated += delta;
  turn.emitter.emit("delta", delta);
}

export function finishActiveTurn(
  sessionId: string,
  payload: {
    assistantMessage?: ActiveTurnState["assistantMessage"];
    budget?: ActiveTurnState["budget"];
    compactedHistory?: boolean;
    error?: string;
  }
): void {
  const turn = getTurnMap().get(sessionId);
  if (!turn) return;
  turn.done = true;
  turn.assistantMessage = payload.assistantMessage;
  turn.budget = payload.budget;
  turn.compactedHistory = payload.compactedHistory;
  turn.error = payload.error;
  turn.emitter.emit("done", payload);
  // Keep snapshot briefly for immediate reconnect replay, then expire
  setTimeout(() => {
    const current = getTurnMap().get(sessionId);
    if (current === turn) getTurnMap().delete(sessionId);
  }, 30_000);
}
