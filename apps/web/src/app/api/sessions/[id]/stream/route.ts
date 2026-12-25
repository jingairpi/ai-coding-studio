import { requireStaff } from "@/lib/auth";
import {
  subscribeEphemeralEvents,
  subscribeSessionEvents,
  type EmittedTimelineEvent,
} from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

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
      const sendEvent = (evt: EmittedTimelineEvent) => {
        if (closed || evt.seq <= lastSeq) return;
        lastSeq = evt.seq;
        const frame = `id: ${evt.seq}\nevent: timeline\ndata: ${JSON.stringify(evt)}\n\n`;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          closed = true;
        }
      };

      const catchUpFromDb = async () => {
        if (closed) return;
        try {
          const missed = await prisma.timelineEvent.findMany({
            where: { sessionId: id, seq: { gt: lastSeq } },
            orderBy: { seq: "asc" },
            take: 100,
          });
          for (const rec of missed) {
            sendEvent({
              id: rec.id,
              sessionId: rec.sessionId,
              seq: rec.seq,
              type: rec.type as EmittedTimelineEvent["type"],
              actorRole: rec.actorRole as EmittedTimelineEvent["actorRole"],
              visibility: rec.visibility as "ALL" | "INTERVIEWER_ONLY",
              payload: JSON.parse(rec.payloadJson || "{}"),
              createdAt: rec.createdAt.toISOString(),
            });
          }
        } catch {
          // ignore transient poll errors
        }
      };

      // Subscribe before initial DB catch-up so zero events slip through
      unsubscribe = subscribeSessionEvents(id, sendEvent);
      unsubscribeEphemeral = subscribeEphemeralEvents(id, (evt) => {
        if (closed || evt.type !== "PRESENCE") return;
        try {
          controller.enqueue(
            encoder.encode(`event: presence\ndata: ${JSON.stringify(evt.payload)}\n\n`)
          );
        } catch {
          closed = true;
        }
      });
      await catchUpFromDb();
      controller.enqueue(encoder.encode(`: connected\n\n`));

      // 1.5s DB catch-up fallback + heartbeat
      pollInterval = setInterval(() => {
        if (closed) return;
        void catchUpFromDb();
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {
          closed = true;
        }
      }, 1500);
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
