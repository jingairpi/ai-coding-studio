import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  requireCandidateSession,
  toCandidateSessionDTO,
} from "@/lib/session-service";

export async function GET() {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  await checkAndEnforceTimeout(auth.session.id);

  const session = await prisma.interviewSession.findUnique({
    where: { id: auth.session.id },
    include: { codingModel: true },
  });
  if (!session) return Response.json({ error: "Session not found" }, { status: 404 });

  const [files, aiMessages, visibleRuns] = await Promise.all([
    prisma.workspaceFile.findMany({ where: { sessionId: session.id } }),
    prisma.aiMessage.findMany({ where: { sessionId: session.id }, orderBy: { seq: "asc" } }),
    prisma.executionRun.findMany({
      where: { sessionId: session.id, kind: "VISIBLE" },
      orderBy: { seq: "desc" },
    }),
  ]);

  return Response.json({
    session: toCandidateSessionDTO(session, files, aiMessages, visibleRuns),
  });
}
