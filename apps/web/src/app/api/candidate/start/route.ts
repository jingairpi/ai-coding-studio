import { z } from "zod";
import { appendTimelineEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  loadLegacyRunFilterBySeq,
  requireCandidateSession,
  toCandidateSessionDTO,
} from "@/lib/session-service";

const StartSchema = z.object({
  consentAccepted: z.literal(true),
});

export async function POST(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  try {
    StartSchema.parse(await req.json());
  } catch {
    return Response.json(
      { error: "You must acknowledge the recording and interview rules before starting." },
      { status: 400 }
    );
  }

  const session = auth.session;
  if (session.status === "LOBBY" || session.status === "SCHEDULED") {
    const startedAt = new Date();
    const totalSec = session.durationSec + session.extraTimeSec;
    const expiresAt = new Date(startedAt.getTime() + totalSec * 1000);

    const updated = await prisma.interviewSession.updateMany({
      where: { id: session.id, status: { in: ["LOBBY", "SCHEDULED"] } },
      data: { status: "ACTIVE", consentAcceptedAt: startedAt, startedAt, expiresAt },
    });

    if (updated.count > 0) {
      await appendTimelineEvent({
        sessionId: session.id,
        type: "STATUS_CHANGED",
        actorRole: "CANDIDATE",
        visibility: "ALL",
        payload: { from: session.status, to: "ACTIVE", expiresAt: expiresAt.toISOString() },
      });
    }
  }

  const refreshed = await prisma.interviewSession.findUnique({
    where: { id: session.id },
    include: { codingModel: true },
  });
  if (!refreshed) return Response.json({ error: "Session not found" }, { status: 404 });

  const [files, aiMessages, visibleRuns] = await Promise.all([
    prisma.workspaceFile.findMany({ where: { sessionId: session.id } }),
    prisma.aiMessage.findMany({ where: { sessionId: session.id }, orderBy: { seq: "asc" } }),
    prisma.executionRun.findMany({
      where: { sessionId: session.id, kind: "VISIBLE" },
      orderBy: { seq: "desc" },
    }),
  ]);
  const legacyRunFilterBySeq = await loadLegacyRunFilterBySeq(prisma, session.id, visibleRuns);

  return Response.json({
    session: toCandidateSessionDTO(
      refreshed,
      files,
      aiMessages,
      visibleRuns,
      legacyRunFilterBySeq
    ),
  });
}
