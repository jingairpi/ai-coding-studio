import { requireStaff } from "@/lib/auth";
import {
  subscribeEphemeralEvents,
  subscribeSessionEvents,
  type EmittedTimelineEvent,
} from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  recoverInterruptedSessionsOnce,
} from "@/lib/session-service";

export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  const targetSession = await prisma.interviewSession.findUnique({
    where: { id },
    select: { interviewerId: true },
  });
  if (!targetSession) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }
  if (auth.staff.role !== "ADMIN" && targetSession.interviewerId !== auth.staff.userId) {
    return Response.json(
      { error: "Only the assigned interviewer or an admin can subscribe to this session" },
      { status: 403 }
    );
  }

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

      // Strictly serialized DB catch-up: ONLY ordered DB reads advance `lastSeq`, so a
      // newer local bus event can never skip an unseen lower-seq event from another Pod.
      let catchingUp = false;
      let needsAnotherPass = false;

      const catchUpFromDb = async () => {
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
            if (missed.length === 100) {
              needsAnotherPass = true;
            }
          } while (needsAnotherPass && !closed);
        } catch {
          // ignore transient poll errors
        } finally {
          catchingUp = false;
        }
      };

      // Use local bus events strictly as an instant wake-up signal for ordered DB catch-up.
      unsubscribe = subscribeSessionEvents(id, () => {
        void catchUpFromDb();
      });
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
      if (!closed) {
        controller.enqueue(encoder.encode(`: connected\n\n`));
      }

      // 1.5s DB catch-up fallback + server-side timeout + cross-pod online/active-file sync
      let lastKnownOnline: boolean | null = null;
      let lastKnownActiveFile: string | null | undefined = undefined;
      const checkPresenceFlip = async () => {
        if (closed) return;
        try {
          const row = await prisma.interviewSession.findUnique({
            where: { id },
            select: { candidateLastSeenAt: true, candidateActiveFile: true },
          });
          if (!row) return;
          const isOnline = Boolean(
            row.candidateLastSeenAt &&
              Date.now() - row.candidateLastSeenAt.getTime() < 25_000
          );
          const changed =
            (lastKnownOnline !== null && isOnline !== lastKnownOnline) ||
            (lastKnownActiveFile !== undefined &&
              row.candidateActiveFile !== lastKnownActiveFile);
          if (changed) {
            controller.enqueue(
              encoder.encode(
                `event: presence\ndata: ${JSON.stringify({
                  online: isOnline,
                  activeFilePath: row.candidateActiveFile,
                })}\n\n`
              )
            );
          }
          lastKnownOnline = isOnline;
          lastKnownActiveFile = row.candidateActiveFile;
        } catch {
          // ignore transient poll errors
        }
      };
      void checkPresenceFlip();

      if (closed) return;
      pollInterval = setInterval(() => {
        if (closed) return;
        void checkAndEnforceTimeout(id).catch(() => undefined);
        void recoverInterruptedSessionsOnce().catch(() => undefined);
        void checkPresenceFlip();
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
