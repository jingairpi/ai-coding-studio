import crypto from "node:crypto";
import { z } from "zod";
import {
  FollowUpPromptSchema,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
} from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { appendTimelineEvent } from "@/lib/event-bus";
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
          await prisma.workspaceFile.upsert({
            where: { sessionId_path: { sessionId: id, path: f.path } },
            update: { content: f.content, readOnly: Boolean(f.readOnly) },
            create: {
              sessionId: id,
              path: f.path,
              content: f.content,
              readOnly: Boolean(f.readOnly),
            },
          });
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
      if (session.status === "EVALUATING") {
        return Response.json(
          { error: "Wait for active evaluation to finish before resuming" },
          { status: 409 }
        );
      }
      const addMs = (cmd.extraMinutes ?? 10) * 60 * 1000;
      const now = Date.now();
      const baseExpiry = session.expiresAt ? Math.max(now, session.expiresAt.getTime()) : now;
      const nextExpiresAt = new Date(baseExpiry + Math.max(addMs, 5 * 60 * 1000));

      await prisma.interviewSession.update({
        where: { id },
        data: {
          status: "ACTIVE",
          endedByInterviewer: false,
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
