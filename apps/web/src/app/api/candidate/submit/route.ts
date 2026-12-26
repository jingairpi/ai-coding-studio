import { appendTimelineEvent } from "@/lib/event-bus";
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
    const froze = await freezeSubmissionAndCreateSnapshot(latest.id, "SUBMITTED");

    if (froze.transitioned) {
      await appendTimelineEvent({
        sessionId: latest.id,
        type: "STATUS_CHANGED",
        actorRole: froze.finalStatus === "TIMED_OUT" ? "SYSTEM" : "CANDIDATE",
        visibility: "ALL",
        payload:
          froze.finalStatus === "TIMED_OUT"
            ? { from: "ACTIVE", to: "TIMED_OUT", reason: "Timer expired" }
            : { from: "ACTIVE", to: "SUBMITTED" },
      });
      // Non-blocking evaluation trigger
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
