import { appendTimelineEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  createWorkspaceSnapshot,
  requireCandidateSession,
  triggerEvaluationAsync,
} from "@/lib/session-service";

export async function POST() {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const latest = await checkAndEnforceTimeout(auth.session.id);
  if (!latest) return Response.json({ error: "Session not found" }, { status: 404 });

  if (latest.status === "ACTIVE") {
    const claimed = await prisma.interviewSession.updateMany({
      where: { id: latest.id, status: "ACTIVE" },
      data: {
        status: "SUBMITTED",
        submittedAt: new Date(),
      },
    });

    if (claimed.count > 0) {
      await createWorkspaceSnapshot(latest.id, "SUBMIT");
      await appendTimelineEvent({
        sessionId: latest.id,
        type: "STATUS_CHANGED",
        actorRole: "CANDIDATE",
        visibility: "ALL",
        payload: { from: "ACTIVE", to: "SUBMITTED" },
      });
      // Stage 3 DV-07: non-blocking evaluation trigger
      triggerEvaluationAsync(latest.id);
    }
  }

  const current = await prisma.interviewSession.findUnique({ where: { id: latest.id } });
  return Response.json({
    ok: true,
    status: current?.status ?? "SUBMITTED",
    submittedAt: current?.submittedAt?.toISOString() ?? new Date().toISOString(),
  });
}
