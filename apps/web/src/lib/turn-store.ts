import crypto from "node:crypto";
import { EventEmitter } from "node:events";

export interface ActiveTurnState {
  turnId: string;
  sessionId: string;
  userMessageId: string;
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
};

function getTurnMap(): Map<string, ActiveTurnState> {
  if (!globalForTurns.__aisActiveTurns) {
    globalForTurns.__aisActiveTurns = new Map();
  }
  return globalForTurns.__aisActiveTurns;
}

export function hasInFlightTurn(sessionId: string): boolean {
  const current = getTurnMap().get(sessionId);
  return Boolean(current && !current.done);
}

export function startActiveTurn(sessionId: string, userMessageId: string): ActiveTurnState {
  const state: ActiveTurnState = {
    turnId: crypto.randomUUID(),
    sessionId,
    userMessageId,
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
