import crypto from "node:crypto";
import { z } from "zod";
import { FollowUpPromptSchema, parseJsonWithSchema } from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { appendTimelineEvent } from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";
import { triggerEvaluationAsync } from "@/lib/session-service";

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
