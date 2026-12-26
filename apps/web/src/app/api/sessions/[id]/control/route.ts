import crypto from "node:crypto";
import { z } from "zod";
import {
  FollowUpPromptSchema,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
} from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import {
  appendTimelineEvent,
  broadcastTimelineEvent,
  emitEphemeralSessionEvent,
} from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";
import {
  createWorkspaceSnapshot,
  freezeSubmissionAndCreateSnapshot,
  triggerEvaluationAsync,
} from "@/lib/session-service";

const ControlSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("EXTEND_TIME"),
    minutes: z.number().int().min(1).max(60),
  }),
  z.object({
    action: z.literal("SEND_FOLLOWUP"),
    text: z.string().trim().min(2).max(2000),
  }),
  z.object({
    action: z.literal("REVEAL_PHASE"),
    phaseId: z.string().min(1).max(64),
  }),
  z.object({
    action: z.literal("END_INTERVIEW"),
  }),
  z.object({
    action: z.literal("RESUME_INTERVIEW"),
    extraMinutes: z.number().int().min(0).max(60).optional(),
  }),
  z.object({
    action: z.literal("RESET_CANDIDATE_BINDING"),
  }),
  z.object({
    action: z.literal("RERUN_EVALUATION"),
  }),
]);

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  try {
    const cmd = ControlSchema.parse(await req.json());
    const session = await prisma.interviewSession.findUnique({ where: { id } });
    if (!session) return Response.json({ error: "Session not found" }, { status: 404 });
    if (auth.staff.role !== "ADMIN" && session.interviewerId !== auth.staff.userId) {
      return Response.json(
        { error: "Only the assigned interviewer or an admin can control this session" },
        { status: 403 }
      );
    }
    if (session.status === "DECIDED") {
      return Response.json(
        { error: "Session final decision is locked and cannot be modified" },
        { status: 409 }
      );
    }

    if (cmd.action === "EXTEND_TIME") {
      const addSec = cmd.minutes * 60;
      const now = new Date();
      const extendResult = await prisma.$transaction(async (tx) => {
        const activeLock = await tx.interviewSession.updateMany({
          where: {
            id,
            OR: [
              { status: { in: ["SCHEDULED", "LOBBY"] } },
              {
                status: "ACTIVE",
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
            ],
          },
          data: { extraTimeSec: { increment: addSec }, lastSeq: { increment: 1 } },
        });
        if (activeLock.count === 0) return { notAllowed: true as const, newExpiresAt: null };
        const current = await tx.interviewSession.findUnique({
          where: { id },
          select: { expiresAt: true, lastSeq: true },
        });
        const newExpiresAt = current?.expiresAt
          ? new Date(current.expiresAt.getTime() + addSec * 1000)
          : null;
        if (newExpiresAt) {
          await tx.interviewSession.update({
            where: { id },
            data: { expiresAt: newExpiresAt },
          });
        }
        const payload = {
          addedMinutes: cmd.minutes,
          newExpiresAt: newExpiresAt?.toISOString() ?? null,
        };
        const evtRecord = await tx.timelineEvent.create({
          data: {
            sessionId: id,
            seq: current!.lastSeq,
            type: "TIME_EXTENDED",
            actorRole: auth.staff.role,
            visibility: "ALL",
            payloadJson: JSON.stringify(payload),
          },
        });
        return { notAllowed: false as const, newExpiresAt, evtRecord, payload };
      });
      if (extendResult.notAllowed) {
        return Response.json(
          { error: "Time can only be extended before submission or expiration" },
          { status: 409 }
        );
      }
      broadcastTimelineEvent({
        id: extendResult.evtRecord.id,
        sessionId: extendResult.evtRecord.sessionId,
        seq: extendResult.evtRecord.seq,
        type: "TIME_EXTENDED",
        actorRole: auth.staff.role,
        visibility: "ALL",
        payload: extendResult.payload,
        createdAt: extendResult.evtRecord.createdAt.toISOString(),
      });
      return Response.json({
        ok: true,
        newExpiresAt: extendResult.newExpiresAt?.toISOString() ?? null,
      });
    }

    if (cmd.action === "SEND_FOLLOWUP") {
      const now = new Date();
      const item = FollowUpPromptSchema.parse({
        id: crypto.randomUUID(),
        text: cmd.text.trim(),
        sentAt: now.toISOString(),
        authorName: auth.staff.name,
      });
      const followUpResult = await prisma.$transaction(async (tx) => {
        const lock = await tx.interviewSession.updateMany({
          where: {
            id,
            OR: [
              { status: { in: ["SCHEDULED", "LOBBY"] } },
              {
                status: "ACTIVE",
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
            ],
          },
          data: { updatedAt: now, lastSeq: { increment: 1 } },
        });
        if (lock.count === 0) return { allowed: false as const };
        const current = await tx.interviewSession.findUnique({
          where: { id },
          select: { followUpPromptsJson: true, lastSeq: true },
        });
        const existing = parseJsonWithSchema(
          current?.followUpPromptsJson || "[]",
          z.array(FollowUpPromptSchema)
        );
        await tx.interviewSession.update({
          where: { id },
          data: { followUpPromptsJson: JSON.stringify([...existing, item]) },
        });
        const evtRecord = await tx.timelineEvent.create({
          data: {
            sessionId: id,
            seq: current!.lastSeq,
            type: "FOLLOWUP_SENT",
            actorRole: auth.staff.role,
            visibility: "ALL",
            payloadJson: JSON.stringify(item),
          },
        });
        return { allowed: true as const, evtRecord };
      });
      if (!followUpResult.allowed) {
        return Response.json(
          { error: "Follow-up prompts can only be sent while the session is open" },
          { status: 409 }
        );
      }
      broadcastTimelineEvent({
        id: followUpResult.evtRecord.id,
        sessionId: followUpResult.evtRecord.sessionId,
        seq: followUpResult.evtRecord.seq,
        type: "FOLLOWUP_SENT",
        actorRole: auth.staff.role,
        visibility: "ALL",
        payload: item,
        createdAt: followUpResult.evtRecord.createdAt.toISOString(),
      });
      return Response.json({ ok: true, followUp: item });
    }

    if (cmd.action === "REVEAL_PHASE") {
      const problemSnapshot = parseJsonWithSchema(
        session.problemSnapshotJson,
        ProblemSnapshotSchema
      );
      const phase = (problemSnapshot.hiddenPhases ?? []).find((p) => p.id === cmd.phaseId);
      if (!phase) {
        return Response.json({ error: "Hidden phase not found in problem snapshot" }, { status: 404 });
      }
      const revealResult = await prisma.$transaction(async (tx) => {
        const now = new Date();
        // Lock the ACTIVE non-expired session row so PostgreSQL serializes phase reveals against freeze
        const activeLock = await tx.interviewSession.updateMany({
          where: {
            id,
            status: "ACTIVE",
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          data: { updatedAt: now },
        });
        if (activeLock.count === 0) {
          return { notActive: true, applied: false, skippedFiles: [] as string[] };
        }
        const current = await tx.interviewSession.findUnique({
          where: { id },
          select: { revealedPhaseIdsJson: true },
        });
        if (!current) {
          return { notActive: true, applied: false, skippedFiles: [] as string[] };
        }
        const revealed = JSON.parse(current.revealedPhaseIdsJson || "[]") as string[];
        if (revealed.includes(phase.id)) {
          return { notActive: false, applied: false, skippedFiles: [] as string[] };
        }
        const nextRevealed = [...revealed, phase.id];
        const skippedFiles: string[] = [];
        for (const f of phase.files) {
          const existing = await tx.workspaceFile.findUnique({
            where: { sessionId_path: { sessionId: id, path: f.path } },
          });
          if (!existing) {
            await tx.workspaceFile.create({
              data: {
                sessionId: id,
                path: f.path,
                content: f.content,
                readOnly: Boolean(f.readOnly),
              },
            });
          } else if (existing.readOnly) {
            await tx.workspaceFile.update({
              where: { sessionId_path: { sessionId: id, path: f.path } },
              data: { content: f.content, readOnly: Boolean(f.readOnly) },
            });
          } else {
            skippedFiles.push(f.path);
          }
        }
        const updatedSession = await tx.interviewSession.update({
          where: { id },
          data: {
            revealedPhaseIdsJson: JSON.stringify(nextRevealed),
            lastSeq: { increment: 1 },
          },
          select: { lastSeq: true },
        });
        const phasePayload = {
          phaseId: phase.id,
          title: phase.title,
          files: phase.files.map((f) => f.path),
          skippedFiles,
        };
        const evtRecord = await tx.timelineEvent.create({
          data: {
            sessionId: id,
            seq: updatedSession.lastSeq,
            type: "PHASE_REVEALED",
            actorRole: auth.staff.role,
            visibility: "ALL",
            payloadJson: JSON.stringify(phasePayload),
          },
        });
        return { notActive: false, applied: true, skippedFiles, evtRecord, phasePayload };
      });

      if (revealResult.notActive) {
        return Response.json(
          { error: "Hidden phases can only be revealed while the interview is ACTIVE" },
          { status: 409 }
        );
      }

      if (revealResult.applied && revealResult.evtRecord && revealResult.phasePayload) {
        broadcastTimelineEvent({
          id: revealResult.evtRecord.id,
          sessionId: revealResult.evtRecord.sessionId,
          seq: revealResult.evtRecord.seq,
          type: "PHASE_REVEALED",
          actorRole: auth.staff.role,
          visibility: "ALL",
          payload: revealResult.phasePayload,
          createdAt: revealResult.evtRecord.createdAt.toISOString(),
        });
        // Snapshot creation runs after the atomic reveal+event commit so a transient snapshot
        // hiccup can never suppress or desynchronize PHASE_REVEALED delivery.
        await createWorkspaceSnapshot(id, "PERIODIC").catch(() => undefined);
      }
      return Response.json({ ok: true, phaseId: phase.id, skippedFiles: revealResult.skippedFiles });
    }

    if (cmd.action === "END_INTERVIEW") {
      const froze = await freezeSubmissionAndCreateSnapshot(id, "SUBMITTED", {
        endedByInterviewer: true,
        endedByName: auth.staff.name,
        actorRole: auth.staff.role,
      });
      if (froze.transitioned) {
        triggerEvaluationAsync(id);
        return Response.json({ ok: true, status: froze.finalStatus });
      }
      if (["SUBMITTED", "TIMED_OUT", "EVALUATING", "EVALUATION_FAILED", "REVIEWED"].includes(session.status)) {
        return Response.json({ ok: true, alreadySubmitted: true });
      }
      return Response.json(
        { error: "Interview can only be ended while ACTIVE" },
        { status: 409 }
      );
    }

    if (cmd.action === "RESUME_INTERVIEW") {
      const now = Date.now();
      const requestedExtraMs = (cmd.extraMinutes ?? 0) * 60 * 1000;
      const existingExpiryMs = session.expiresAt ? session.expiresAt.getTime() : 0;
      const nextExpiresAt =
        existingExpiryMs <= now
          ? new Date(now + Math.max(requestedExtraMs, 5 * 60 * 1000))
          : new Date(existingExpiryMs + requestedExtraMs);

      const resumePayload = {
        resumedBy: auth.staff.name,
        expiresAt: nextExpiresAt.toISOString(),
      };
      const resumeResult = await prisma.$transaction(async (tx) => {
        const resumed = await tx.interviewSession.updateMany({
          where: {
            id,
            status: {
              in: ["SUBMITTED", "TIMED_OUT", "EVALUATING", "EVALUATION_FAILED", "REVIEWED"],
            },
          },
          data: {
            status: "ACTIVE",
            endedByInterviewer: false,
            evaluationEpoch: { increment: 1 },
            evaluationLeaseUntil: null,
            expiresAt: nextExpiresAt,
            submittedAt: null,
            completedAt: null,
            lastSeq: { increment: 1 },
          },
        });
        if (resumed.count === 0) {
          return { resumed: false as const };
        }
        // Preserve legacy pre-backfill evaluator usage before deleting the pre-decision report
        const existingSession = await tx.interviewSession.findUnique({
          where: { id },
          select: {
            lastSeq: true,
            totalEvaluatorInputTokens: true,
            totalEvaluatorOutputTokens: true,
            totalEvaluatorCostUsd: true,
            evaluation: {
              select: {
                decidedAt: true,
                evaluatorInputTokens: true,
                evaluatorOutputTokens: true,
                evaluatorCostUsd: true,
              },
            },
          },
        });
        if (
          existingSession?.evaluation &&
          !existingSession.evaluation.decidedAt &&
          existingSession.totalEvaluatorInputTokens === 0 &&
          existingSession.totalEvaluatorOutputTokens === 0 &&
          existingSession.totalEvaluatorCostUsd === 0 &&
          (existingSession.evaluation.evaluatorInputTokens > 0 ||
            existingSession.evaluation.evaluatorOutputTokens > 0 ||
            existingSession.evaluation.evaluatorCostUsd > 0)
        ) {
          await tx.interviewSession.update({
            where: { id },
            data: {
              totalEvaluatorInputTokens: existingSession.evaluation.evaluatorInputTokens,
              totalEvaluatorOutputTokens: existingSession.evaluation.evaluatorOutputTokens,
              totalEvaluatorCostUsd: existingSession.evaluation.evaluatorCostUsd,
            },
          });
        }
        // Clear any pre-decision EvaluationReport so stale scores from the prior attempt
        // can never bleed into the next submission's review or manual fallback.
        await tx.evaluationReport.deleteMany({
          where: { sessionId: id, decidedAt: null },
        });
        // Persist INTERVIEW_RESUMED atomically with the ACTIVE transition so a candidate can
        // never be stranded on the submitted screen with a running clock if event write fails.
        const evtRecord = await tx.timelineEvent.create({
          data: {
            sessionId: id,
            seq: existingSession!.lastSeq,
            type: "INTERVIEW_RESUMED",
            actorRole: auth.staff.role,
            visibility: "ALL",
            payloadJson: JSON.stringify(resumePayload),
          },
        });
        return { resumed: true as const, evtRecord };
      });
      if (!resumeResult.resumed) {
        return Response.json(
          { error: "Session cannot be resumed from its current status" },
          { status: 409 }
        );
      }
      broadcastTimelineEvent({
        id: resumeResult.evtRecord.id,
        sessionId: resumeResult.evtRecord.sessionId,
        seq: resumeResult.evtRecord.seq,
        type: "INTERVIEW_RESUMED",
        actorRole: auth.staff.role,
        visibility: "ALL",
        payload: resumePayload,
        createdAt: resumeResult.evtRecord.createdAt.toISOString(),
      });
      return Response.json({ ok: true, expiresAt: nextExpiresAt.toISOString() });
    }

    if (cmd.action === "RESET_CANDIDATE_BINDING") {
      await prisma.interviewSession.update({
        where: { id },
        data: { candidateBindingHash: null },
      });
      // Keep audit record INTERVIEWER_ONLY so newly re-bound candidate streams replaying history
      // never disconnect themselves; active old sockets disconnect via ephemeral channel below.
      await appendTimelineEvent({
        sessionId: id,
        type: "BINDING_RESET",
        actorRole: auth.staff.role,
        visibility: "INTERVIEWER_ONLY",
        payload: { resetBy: auth.staff.name },
      });
      emitEphemeralSessionEvent(id, {
        type: "BINDING_RESET",
        payload: { resetBy: auth.staff.name },
      });
      return Response.json({ ok: true });
    }

    if (cmd.action === "RERUN_EVALUATION") {
      if (session.status === "DECIDED") {
        return Response.json(
          { error: "Cannot re-run evaluation after final decision is locked" },
          { status: 409 }
        );
      }
      if (!["SUBMITTED", "TIMED_OUT", "EVALUATION_FAILED", "REVIEWED"].includes(session.status)) {
        return Response.json(
          { error: "Evaluation can only be re-run after submission" },
          { status: 409 }
        );
      }
      triggerEvaluationAsync(id, { allowReviewedRerun: true });
      return Response.json({ ok: true, status: "EVALUATING" });
    }

    return Response.json({ error: "Unsupported action" }, { status: 400 });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Control action failed" },
      { status: 400 }
    );
  }
}
