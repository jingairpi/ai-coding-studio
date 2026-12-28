import { EventEmitter } from "node:events";
import type { ActorRole, TimelineEventType } from "@ais/shared";
import { ensureDbReady, prisma } from "./prisma.ts";

export interface EmittedTimelineEvent {
  id: string;
  sessionId: string;
  seq: number;
  type: TimelineEventType;
  actorRole: ActorRole;
  visibility: "ALL" | "INTERVIEWER_ONLY";
  payload: Record<string, unknown>;
  createdAt: string;
}

const globalForBus = globalThis as unknown as {
  __aisEventBus?: EventEmitter;
};

function getEventBus(): EventEmitter {
  if (!globalForBus.__aisEventBus) {
    const bus = new EventEmitter();
    bus.setMaxListeners(200);
    globalForBus.__aisEventBus = bus;
  }
  return globalForBus.__aisEventBus;
}

export interface EphemeralSessionEvent {
  type: "PRESENCE" | "BINDING_RESET";
  payload: Record<string, unknown>;
}

export interface TimelineTxClient {
  interviewSession: Pick<typeof prisma.interviewSession, "update">;
  timelineEvent: Pick<typeof prisma.timelineEvent, "create">;
}

/**
 * Persists a monotonic per-session TimelineEvent inside an existing DB transaction.
 * Callers MUST call `broadcastTimelineEvent(event)` ONLY AFTER the transaction commits.
 */
export async function appendTimelineEventInTx(
  tx: TimelineTxClient,
  params: {
    sessionId: string;
    type: TimelineEventType;
    actorRole: ActorRole;
    visibility?: "ALL" | "INTERVIEWER_ONLY";
    payload?: Record<string, unknown>;
  }
): Promise<EmittedTimelineEvent> {
  const visibility = params.visibility ?? "INTERVIEWER_ONLY";
  const payload = params.payload ?? {};

  const updated = await tx.interviewSession.update({
    where: { id: params.sessionId },
    data: { lastSeq: { increment: 1 } },
    select: { lastSeq: true },
  });

  const record = await tx.timelineEvent.create({
    data: {
      sessionId: params.sessionId,
      seq: updated.lastSeq,
      type: params.type,
      actorRole: params.actorRole,
      visibility,
      payloadJson: JSON.stringify(payload),
    },
  });

  return {
    id: record.id,
    sessionId: record.sessionId,
    seq: record.seq,
    type: record.type as TimelineEventType,
    actorRole: record.actorRole as ActorRole,
    visibility: record.visibility as "ALL" | "INTERVIEWER_ONLY",
    payload,
    createdAt: record.createdAt.toISOString(),
  };
}

/**
 * Atomically reserves a monotonic per-session `seq` and persists TimelineEvent
 * inside a single DB transaction so concurrent commits can never skip an event
 * during `seq > lastSeq` polling, then broadcasts via global EventBus.
 */
export async function appendTimelineEvent(params: {
  sessionId: string;
  type: TimelineEventType;
  actorRole: ActorRole;
  visibility?: "ALL" | "INTERVIEWER_ONLY";
  payload?: Record<string, unknown>;
}): Promise<EmittedTimelineEvent> {
  await ensureDbReady();
  const event = await prisma.$transaction((tx) => appendTimelineEventInTx(tx, params));
  getEventBus().emit(`session:${params.sessionId}`, event);
  return event;
}

export function broadcastTimelineEvent(event: EmittedTimelineEvent): void {
  getEventBus().emit(`session:${event.sessionId}`, event);
}

export function subscribeSessionEvents(
  sessionId: string,
  listener: (event: EmittedTimelineEvent) => void
): () => void {
  const bus = getEventBus();
  const channel = `session:${sessionId}`;
  bus.on(channel, listener);
  return () => {
    bus.off(channel, listener);
  };
}

export function emitEphemeralSessionEvent(
  sessionId: string,
  event: EphemeralSessionEvent
): void {
  getEventBus().emit(`ephemeral:${sessionId}`, event);
}

export function subscribeEphemeralEvents(
  sessionId: string,
  listener: (event: EphemeralSessionEvent) => void
): () => void {
  const bus = getEventBus();
  const channel = `ephemeral:${sessionId}`;
  bus.on(channel, listener);
  return () => {
    bus.off(channel, listener);
  };
}
