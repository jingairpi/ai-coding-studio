import {
  AiDimensionScoreSchema,
  computeFinalScoreWithOverrides,
  getApplicableRubric,
  parseJsonWithSchema,
  RubricSchema,
  SubmitDecisionSchema,
} from "@ais/shared";
import { z } from "zod";
import { requireStaff } from "@/lib/auth";
import { appendTimelineEventInTx, broadcastTimelineEvent } from "@/lib/event-bus";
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
    if (auth.staff.role !== "ADMIN" && session.interviewerId !== auth.staff.userId) {
      return Response.json(
        { error: "Only the assigned interviewer or an admin can submit a final decision" },
        { status: 403 }
      );
    }
    if (session.status === "DECIDED") {
      return Response.json(
        { error: "Final decision is already locked for this session" },
        { status: 409 }
      );
    }
    if (session.status !== "REVIEWED" && session.status !== "EVALUATION_FAILED") {
      return Response.json(
        { error: "Interview must be in REVIEWED or EVALUATION_FAILED status before submitting a decision" },
        { status: 409 }
      );
    }

    const rubric = parseJsonWithSchema(session.rubricSnapshotJson, RubricSchema);
    const revealedPhaseIds = JSON.parse(session.revealedPhaseIdsJson || "[]") as string[];
    const applicableRubric = getApplicableRubric(rubric, revealedPhaseIds);

    const aiScores =
      session.evaluation &&
      session.evaluation.status === "COMPLETED" &&
      session.evaluation.evaluationEpoch === session.evaluationEpoch
        ? parseJsonWithSchema(
            session.evaluation.aiDimensionScoresJson,
            z.array(AiDimensionScoreSchema)
          )
        : [];

    const computed = computeFinalScoreWithOverrides(applicableRubric, aiScores, body.overrides);

    if (body.expectedEvaluationEpoch === undefined) {
      return Response.json(
        { error: "expectedEvaluationEpoch is required to lock a final decision" },
        { status: 400 }
      );
    }
    const expectedEpoch = body.expectedEvaluationEpoch;
    const txResult = await prisma.$transaction(async (tx) => {
      const locked = await tx.interviewSession.updateMany({
        where: {
          id,
          status: { in: ["REVIEWED", "EVALUATION_FAILED"] },
          evaluationEpoch: expectedEpoch,
        },
        data: { status: "DECIDED" },
      });
      if (locked.count === 0) {
        return null;
      }

      const report = await tx.evaluationReport.upsert({
        where: { sessionId: id },
        update: {
          interviewerOverridesJson: JSON.stringify(body.overrides),
          finalWeightedScore: computed.finalWeightedScore,
          humanAiDelta: computed.humanAiDelta,
          interviewerSummary: body.interviewerSummary.trim(),
          decision: body.decision,
          decisionRationale: body.decisionRationale.trim(),
          decidedById: auth.staff.userId,
          decidedAt: new Date(),
        },
        create: {
          sessionId: id,
          evaluationEpoch: session.evaluationEpoch,
          evaluatorModelId: session.evaluatorModelId,
          status: "FAILED",
          deterministicMetricsJson: "{}",
          aiDimensionScoresJson: "[]",
          aiWeightedScore: null,
          aiSummary: "Manual evaluation completed by interviewer.",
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

      const evt = await appendTimelineEventInTx(tx, {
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

      return { report, evt };
    });

    if (!txResult) {
      return Response.json(
        { error: "Session status changed concurrently; decision could not be locked" },
        { status: 409 }
      );
    }

    broadcastTimelineEvent(txResult.evt);

    return Response.json({
      decision: txResult.report.decision,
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
