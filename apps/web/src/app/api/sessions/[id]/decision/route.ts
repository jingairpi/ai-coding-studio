import {
  AiDimensionScoreSchema,
  computeFinalScoreWithOverrides,
  parseJsonWithSchema,
  RubricSchema,
  SubmitDecisionSchema,
} from "@ais/shared";
import { z } from "zod";
import { requireStaff } from "@/lib/auth";
import { appendTimelineEvent } from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  try {
    const body = SubmitDecisionSchema.parse(await req.json());
    const session = await prisma.interviewSession.findUnique({
      where: { id },
      include: { evaluation: true },
    });
    if (!session) return Response.json({ error: "Session not found" }, { status: 404 });
    if (!session.evaluation || session.evaluation.status !== "COMPLETED") {
      return Response.json(
        { error: "Automated evaluation must complete before submitting a final decision" },
        { status: 409 }
      );
    }

    const rubric = parseJsonWithSchema(session.rubricSnapshotJson, RubricSchema);
    const aiScores = parseJsonWithSchema(
      session.evaluation.aiDimensionScoresJson,
      z.array(AiDimensionScoreSchema)
    );

    const computed = computeFinalScoreWithOverrides(rubric, aiScores, body.overrides);

    const updatedReport = await prisma.evaluationReport.update({
      where: { sessionId: id },
      data: {
        interviewerOverridesJson: JSON.stringify(body.overrides),
        finalWeightedScore: computed.finalWeightedScore,
        humanAiDelta: computed.humanAiDelta,
        interviewerSummary: body.interviewerSummary.trim(),
        decision: body.decision,
        decisionRationale: body.decisionRationale.trim(),
        decidedById: auth.staff.userId,
        decidedAt: new Date(),
      },
    });

    await prisma.interviewSession.update({
      where: { id },
      data: { status: "DECIDED" },
    });

    await appendTimelineEvent({
      sessionId: id,
      type: "DECISION_SUBMITTED",
      actorRole: auth.staff.role,
      visibility: "INTERVIEWER_ONLY",
      payload: {
        decision: body.decision,
        aiWeightedScore: computed.aiWeightedScore,
        finalWeightedScore: computed.finalWeightedScore,
        humanAiDelta: computed.humanAiDelta,
        decidedBy: auth.staff.name,
      },
    });

    return Response.json({
      decision: updatedReport.decision,
      aiWeightedScore: computed.aiWeightedScore,
      finalWeightedScore: computed.finalWeightedScore,
      humanAiDelta: computed.humanAiDelta,
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to submit decision" },
      { status: 400 }
    );
  }
}
