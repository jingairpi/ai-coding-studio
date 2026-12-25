import type { SessionStatus } from "./types.ts";

const ALLOWED_TRANSITIONS: Record<SessionStatus, ReadonlyArray<SessionStatus>> = {
  SCHEDULED: ["LOBBY"],
  LOBBY: ["ACTIVE"],
  ACTIVE: ["SUBMITTED", "TIMED_OUT"],
  SUBMITTED: ["EVALUATING", "ACTIVE"],
  TIMED_OUT: ["EVALUATING", "ACTIVE"],
  EVALUATING: ["REVIEWED", "EVALUATION_FAILED", "ACTIVE"],
  EVALUATION_FAILED: ["EVALUATING", "ACTIVE", "DECIDED"],
  REVIEWED: ["DECIDED", "EVALUATING", "ACTIVE"],
  DECIDED: [],
};

export function canTransitionSessionStatus(
  from: SessionStatus,
  to: SessionStatus
): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertValidSessionTransition(
  from: SessionStatus,
  to: SessionStatus
): void {
  if (!canTransitionSessionStatus(from, to)) {
    throw new Error(`Invalid session status transition: ${from} -> ${to}`);
  }
}

export function isCandidateEditableStatus(status: SessionStatus): boolean {
  return status === "ACTIVE";
}

export function isTerminalCandidateStatus(status: SessionStatus): boolean {
  return (
    status === "SUBMITTED" ||
    status === "TIMED_OUT" ||
    status === "EVALUATING" ||
    status === "EVALUATION_FAILED" ||
    status === "REVIEWED" ||
    status === "DECIDED"
  );
}

export function computeRemainingSec(
  expiresAt: Date | string | null | undefined,
  now: Date = new Date()
): number {
  if (!expiresAt) return 0;
  const expiryMs = typeof expiresAt === "string" ? new Date(expiresAt).getTime() : expiresAt.getTime();
  return Math.max(0, Math.ceil((expiryMs - now.getTime()) / 1000));
}

export function isSessionExpired(
  status: SessionStatus,
  expiresAt: Date | string | null | undefined,
  now: Date = new Date()
): boolean {
  if (status !== "ACTIVE" || !expiresAt) return false;
  const expiryMs = typeof expiresAt === "string" ? new Date(expiresAt).getTime() : expiresAt.getTime();
  return now.getTime() >= expiryMs;
}
