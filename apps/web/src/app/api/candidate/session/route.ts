import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  loadLegacyRunFilterBySeq,
  requireCandidateSession,
  toCandidateSessionDTO,
} from "@/lib/session-service";

export async function GET() {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  await checkAndEnforceTimeout(auth.session.id);

  const hydrated = await prisma.$transaction(
    async (tx) => {
      const s = await tx.interviewSession.findUnique({
        where: { id: auth.session.id },
        include: { codingModel: true },
      });
      if (!s) return null;
      const files = await tx.workspaceFile.findMany({ where: { sessionId: s.id } });
      const aiMessages = await tx.aiMessage.findMany({
        where: { sessionId: s.id },
        orderBy: { seq: "asc" },
      });
      const visibleRuns = await tx.executionRun.findMany({
        where: { sessionId: s.id, kind: "VISIBLE" },
        orderBy: { seq: "desc" },
      });
      const legacyRunFilterBySeq = await loadLegacyRunFilterBySeq(tx, s.id, visibleRuns);
      return { s, files, aiMessages, visibleRuns, legacyRunFilterBySeq };
    },
    { isolationLevel: "Serializable" }
  );
  if (!hydrated) return Response.json({ error: "Session not found" }, { status: 404 });

  return Response.json({
    session: toCandidateSessionDTO(
      hydrated.s,
      hydrated.files,
      hydrated.aiMessages,
      hydrated.visibleRuns,
      hydrated.legacyRunFilterBySeq
    ),
  });
}
