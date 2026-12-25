import { subscribeSessionEvents, type EmittedTimelineEvent } from "@/lib/event-bus";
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
 * Candidate-safe SSE stream (Stage 3 DV-05):
 * Strictly filters to visibility === "ALL" and allowlisted event types.
 */
export async function GET(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const sessionId = auth.session.id;
  const url = new URL(req.url);
  let lastSeq = Number(
    req.headers.get("last-event-id") ?? url.searchParams.get("afterSeq") ?? "0"
  );
  if (Number.isNaN(lastSeq)) lastSeq = 0;

  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let pollInterval: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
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
          closed = true;
        }
      };

      const catchUp = async () => {
        if (closed) return;
        try {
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
        } catch {
          // ignore transient poll error
        }
      };

      unsubscribe = subscribeSessionEvents(sessionId, sendIfAllowed);
      await catchUp();
      controller.enqueue(encoder.encode(`: connected\n\n`));

      pollInterval = setInterval(() => {
        if (closed) return;
        void catchUp();
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {
          closed = true;
        }
      }, 2000);
    },
    cancel() {
      closed = true;
      if (unsubscribe) unsubscribe();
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
