import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  freezeSubmissionAndCreateSnapshot,
  requireCandidateSession,
  triggerEvaluationAsync,
} from "@/lib/session-service";

export async function POST() {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const latest = await checkAndEnforceTimeout(auth.session.id);
  if (!latest) return Response.json({ error: "Session not found" }, { status: 404 });

  if (latest.status === "ACTIVE") {
    const froze = await freezeSubmissionAndCreateSnapshot(latest.id, "SUBMITTED", {
      actorRole: "CANDIDATE",
    });

    if (froze.transitioned) {
      // Non-blocking evaluation trigger (STATUS_CHANGED event was persisted & broadcast atomically)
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
