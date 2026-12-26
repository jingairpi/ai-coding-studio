import {
  subscribeEphemeralEvents,
  subscribeSessionEvents,
  type EmittedTimelineEvent,
} from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import { requireCandidateSession } from "@/lib/session-service";

export const dynamic = "force-dynamic";

const ALLOWED_CANDIDATE_EVENTS = new Set([
  "TIME_EXTENDED",
  "FOLLOWUP_SENT",
  "PHASE_REVEALED",
  "INTERVIEW_ENDED",
  "INTERVIEW_RESUMED",
  "STATUS_CHANGED",
]);

/**
 * Candidate-safe SSE stream:
 * Strictly filters to visibility === "ALL" and allowlisted event types.
 * Uses local EventBus only as a wake-up signal; ONLY ordered DB reads advance `lastSeq`
 * so cross-pod events (e.g., interviewer phase reveal on Pod B vs candidate save on Pod A)
 * can never be skipped.
 */
export async function GET(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const sessionId = auth.session.id;
  const boundHash = auth.session.candidateBindingHash;
  const url = new URL(req.url);
  let lastSeq = Number(
    req.headers.get("last-event-id") ?? url.searchParams.get("afterSeq") ?? "0"
  );
  if (Number.isNaN(lastSeq)) lastSeq = 0;

  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let unsubscribeEphemeral: (() => void) | null = null;
  let pollInterval: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const closeStream = () => {
        if (closed) return;
        closed = true;
        if (unsubscribe) unsubscribe();
        if (unsubscribeEphemeral) unsubscribeEphemeral();
        if (pollInterval) clearInterval(pollInterval);
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      const sendIfAllowed = (evt: EmittedTimelineEvent) => {
        if (closed || evt.seq <= lastSeq) return;
        lastSeq = evt.seq;
        if (evt.visibility !== "ALL" || !ALLOWED_CANDIDATE_EVENTS.has(evt.type)) {
          return;
        }
        const safeFrame = `id: ${evt.seq}\nevent: candidate_update\ndata: ${JSON.stringify({
          seq: evt.seq,
          type: evt.type,
          payload: evt.payload,
          createdAt: evt.createdAt,
        })}\n\n`;
        try {
          controller.enqueue(encoder.encode(safeFrame));
        } catch {
          closeStream();
        }
      };

      let catchingUp = false;
      let needsAnotherPass = false;

      const catchUp = async () => {
        if (closed) return;
        if (catchingUp) {
          needsAnotherPass = true;
          return;
        }
        catchingUp = true;
        try {
          do {
            needsAnotherPass = false;
            const missed = await prisma.timelineEvent.findMany({
              where: { sessionId, seq: { gt: lastSeq }, visibility: "ALL" },
              orderBy: { seq: "asc" },
              take: 50,
            });
            for (const rec of missed) {
              sendIfAllowed({
                id: rec.id,
                sessionId: rec.sessionId,
                seq: rec.seq,
                type: rec.type as EmittedTimelineEvent["type"],
                actorRole: rec.actorRole as EmittedTimelineEvent["actorRole"],
                visibility: "ALL",
                payload: JSON.parse(rec.payloadJson || "{}"),
                createdAt: rec.createdAt.toISOString(),
              });
            }
            if (missed.length === 50) {
              needsAnotherPass = true;
            }
          } while (needsAnotherPass && !closed);
        } catch {
          // ignore transient poll error
        } finally {
          catchingUp = false;
        }
      };

      unsubscribe = subscribeSessionEvents(sessionId, (evt) => {
        if (evt.visibility === "ALL") {
          void catchUp();
        }
      });
      unsubscribeEphemeral = subscribeEphemeralEvents(sessionId, (evt) => {
        if (closed || evt.type !== "BINDING_RESET") return;
        try {
          controller.enqueue(
            encoder.encode(
              `event: candidate_update\ndata: ${JSON.stringify({
                type: "BINDING_RESET",
                payload: evt.payload,
              })}\n\n`
            )
          );
        } catch {
          // ignore
        }
        closeStream();
      });
      await catchUp();
      if (!closed) {
        controller.enqueue(encoder.encode(`: connected\n\n`));
      }

      const checkBindingStillValid = async () => {
        if (closed || !boundHash) return;
        try {
          const row = await prisma.interviewSession.findUnique({
            where: { id: sessionId },
            select: { candidateBindingHash: true },
          });
          if (!row || row.candidateBindingHash !== boundHash) {
            controller.enqueue(
              encoder.encode(
                `event: candidate_update\ndata: ${JSON.stringify({
                  type: "BINDING_RESET",
                  payload: { reason: "Interviewer reset candidate binding" },
                })}\n\n`
              )
            );
            closeStream();
          }
        } catch {
          // ignore transient poll error
        }
      };

      if (closed) return;
      pollInterval = setInterval(() => {
        if (closed) return;
        void checkBindingStillValid();
        void catchUp();
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {
          closeStream();
        }
      }, 2000);
    },
    cancel() {
      closed = true;
      if (unsubscribe) unsubscribe();
      if (unsubscribeEphemeral) unsubscribeEphemeral();
      if (pollInterval) clearInterval(pollInterval);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
