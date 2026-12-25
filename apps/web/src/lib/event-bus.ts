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

/**
 * Atomically reserves a monotonic per-session `seq` (Stage 3 DV-02),
 * persists TimelineEvent, and broadcasts via global EventBus (Stage 3 DV-03).
 */
export async function appendTimelineEvent(params: {
  sessionId: string;
  type: TimelineEventType;
  actorRole: ActorRole;
  visibility?: "ALL" | "INTERVIEWER_ONLY";
  payload?: Record<string, unknown>;
}): Promise<EmittedTimelineEvent> {
  await ensureDbReady();
  const visibility = params.visibility ?? "INTERVIEWER_ONLY";
  const payload = params.payload ?? {};

  const updated = await prisma.interviewSession.update({
    where: { id: params.sessionId },
    data: { lastSeq: { increment: 1 } },
    select: { lastSeq: true },
  });

  const record = await prisma.timelineEvent.create({
    data: {
      sessionId: params.sessionId,
      seq: updated.lastSeq,
      type: params.type,
      actorRole: params.actorRole,
      visibility,
      payloadJson: JSON.stringify(payload),
    },
  });

  const event: EmittedTimelineEvent = {
    id: record.id,
    sessionId: record.sessionId,
    seq: record.seq,
    type: record.type as TimelineEventType,
    actorRole: record.actorRole as ActorRole,
    visibility: record.visibility as "ALL" | "INTERVIEWER_ONLY",
    payload,
    createdAt: record.createdAt.toISOString(),
  };

  getEventBus().emit(`session:${params.sessionId}`, event);
  return event;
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
