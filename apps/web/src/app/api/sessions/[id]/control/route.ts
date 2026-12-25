import crypto from "node:crypto";
import { z } from "zod";
import {
  FollowUpPromptSchema,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
} from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { appendTimelineEvent, emitEphemeralSessionEvent } from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";
import { createWorkspaceSnapshot, triggerEvaluationAsync } from "@/lib/session-service";

const ControlSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("EXTEND_TIME"),
    minutes: z.number().int().min(1).max(60),
  }),
  z.object({
    action: z.literal("SEND_FOLLOWUP"),
    text: z.string().min(2).max(2000),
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

    if (cmd.action === "EXTEND_TIME") {
      const addSec = cmd.minutes * 60;
      const newExpiresAt = session.expiresAt
        ? new Date(session.expiresAt.getTime() + addSec * 1000)
        : null;
      await prisma.interviewSession.update({
        where: { id },
        data: {
          extraTimeSec: { increment: addSec },
          ...(newExpiresAt ? { expiresAt: newExpiresAt } : {}),
        },
      });
      await appendTimelineEvent({
        sessionId: id,
        type: "TIME_EXTENDED",
        actorRole: auth.staff.role,
        visibility: "ALL",
        payload: {
          addedMinutes: cmd.minutes,
          newExpiresAt: newExpiresAt?.toISOString() ?? null,
        },
      });
      return Response.json({ ok: true, newExpiresAt: newExpiresAt?.toISOString() ?? null });
    }

    if (cmd.action === "SEND_FOLLOWUP") {
      const existing = parseJsonWithSchema(
        session.followUpPromptsJson || "[]",
        z.array(FollowUpPromptSchema)
      );
      const item = {
        id: crypto.randomUUID(),
        text: cmd.text.trim(),
        sentAt: new Date().toISOString(),
        authorName: auth.staff.name,
      };
      const updated = [...existing, item];
      await prisma.interviewSession.update({
        where: { id },
        data: { followUpPromptsJson: JSON.stringify(updated) },
      });
      await appendTimelineEvent({
        sessionId: id,
        type: "FOLLOWUP_SENT",
        actorRole: auth.staff.role,
        visibility: "ALL",
        payload: item,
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
      const revealed = JSON.parse(session.revealedPhaseIdsJson || "[]") as string[];
      if (!revealed.includes(phase.id)) {
        const nextRevealed = [...revealed, phase.id];
        for (const f of phase.files) {
          const existing = await prisma.workspaceFile.findUnique({
            where: { sessionId_path: { sessionId: id, path: f.path } },
          });
          if (!existing) {
            await prisma.workspaceFile.create({
              data: {
                sessionId: id,
                path: f.path,
                content: f.content,
                readOnly: Boolean(f.readOnly),
              },
            });
          } else if (existing.readOnly || f.readOnly) {
            // Only update read-only spec/reference files; never clobber candidate edits
            await prisma.workspaceFile.update({
              where: { sessionId_path: { sessionId: id, path: f.path } },
              data: { content: f.content, readOnly: Boolean(f.readOnly) },
            });
          }
        }
        await prisma.interviewSession.update({
          where: { id },
          data: { revealedPhaseIdsJson: JSON.stringify(nextRevealed) },
        });
        await createWorkspaceSnapshot(id, "PERIODIC");
        await appendTimelineEvent({
          sessionId: id,
          type: "PHASE_REVEALED",
          actorRole: auth.staff.role,
          visibility: "ALL",
          payload: {
            phaseId: phase.id,
            title: phase.title,
            files: phase.files.map((f) => f.path),
          },
        });
      }
      return Response.json({ ok: true, phaseId: phase.id });
    }

    if (cmd.action === "END_INTERVIEW") {
      if (session.status === "DECIDED") {
        return Response.json({ error: "Session already decided" }, { status: 409 });
      }
      const claimed = await prisma.interviewSession.updateMany({
        where: { id, status: "ACTIVE" },
        data: {
          status: "SUBMITTED",
          endedByInterviewer: true,
          preEndStatus: "ACTIVE",
          submittedAt: new Date(),
        },
      });
      if (claimed.count > 0) {
        await createWorkspaceSnapshot(id, "SUBMIT");
        await appendTimelineEvent({
          sessionId: id,
          type: "INTERVIEW_ENDED",
          actorRole: auth.staff.role,
          visibility: "ALL",
          payload: { endedBy: auth.staff.name },
        });
        triggerEvaluationAsync(id);
      }
      return Response.json({ ok: true });
    }

    if (cmd.action === "RESUME_INTERVIEW") {
      if (session.status === "DECIDED") {
        return Response.json(
          { error: "Cannot resume an interview after the final decision is locked" },
          { status: 409 }
        );
      }
      const now = Date.now();
      const requestedExtraMs = (cmd.extraMinutes ?? 0) * 60 * 1000;
      const existingExpiryMs = session.expiresAt ? session.expiresAt.getTime() : 0;
      const nextExpiresAt =
        existingExpiryMs <= now
          ? new Date(now + Math.max(requestedExtraMs, 5 * 60 * 1000))
          : new Date(existingExpiryMs + requestedExtraMs);

      await prisma.interviewSession.update({
        where: { id },
        data: {
          status: "ACTIVE",
          endedByInterviewer: false,
          evaluationEpoch: { increment: 1 },
          expiresAt: nextExpiresAt,
          submittedAt: null,
        },
      });
      await appendTimelineEvent({
        sessionId: id,
        type: "INTERVIEW_RESUMED",
        actorRole: auth.staff.role,
        visibility: "ALL",
        payload: { resumedBy: auth.staff.name, expiresAt: nextExpiresAt.toISOString() },
      });
      return Response.json({ ok: true, expiresAt: nextExpiresAt.toISOString() });
    }

    if (cmd.action === "RESET_CANDIDATE_BINDING") {
      await prisma.interviewSession.update({
        where: { id },
        data: { candidateBindingHash: null },
      });
      await appendTimelineEvent({
        sessionId: id,
        type: "BINDING_RESET",
        actorRole: auth.staff.role,
        visibility: "ALL",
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
      triggerEvaluationAsync(id);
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
