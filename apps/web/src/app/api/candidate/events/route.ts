import { z } from "zod";
import { appendTimelineEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  createWorkspaceSnapshot,
  requireCandidateSession,
} from "@/lib/session-service";

const CandidateEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("AI_CODE_APPLIED"),
    messageId: z.string().min(1),
    filePath: z.string().min(1).max(200),
    linesInserted: z.number().int().min(0),
    mode: z.enum(["REPLACE_FILE", "REPLACE_SELECTION"]).default("REPLACE_FILE"),
  }),
  z.object({
    kind: z.literal("AI_HUNK_REVIEWED"),
    messageId: z.string().min(1),
    filePath: z.string().min(1).max(200),
    action: z.enum(["KEEP", "UNDO"]),
    count: z.number().int().min(1).max(200).default(1),
  }),
  z.object({
    kind: z.literal("INTEGRITY_SIGNAL"),
    signal: z.enum(["LARGE_PASTE", "TAB_BLUR"]),
    detail: z.string().max(300).optional(),
  }),
]);

export async function POST(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const latest = await checkAndEnforceTimeout(auth.session.id);
  if (!latest || latest.status !== "ACTIVE") {
    return Response.json({ ok: false }, { status: 409 });
  }

  try {
    const evt = CandidateEventSchema.parse(await req.json());
    if (evt.kind === "AI_CODE_APPLIED") {
      await prisma.aiMessage.updateMany({
        where: { id: evt.messageId, sessionId: latest.id },
        data: { appliedCount: { increment: 1 } },
      });
      await appendTimelineEvent({
        sessionId: latest.id,
        type: "AI_CODE_APPLIED",
        actorRole: "CANDIDATE",
        visibility: "INTERVIEWER_ONLY",
        payload: {
          messageId: evt.messageId,
          filePath: evt.filePath,
          linesInserted: evt.linesInserted,
          mode: evt.mode,
        },
      });
      await createWorkspaceSnapshot(latest.id, "AI_APPLY");
      return Response.json({ ok: true });
    }

    if (evt.kind === "AI_HUNK_REVIEWED") {
      await prisma.aiMessage.updateMany({
        where: { id: evt.messageId, sessionId: latest.id },
        data:
          evt.action === "KEEP"
            ? { hunksKept: { increment: evt.count } }
            : { hunksUndone: { increment: evt.count } },
      });

      if (evt.action === "UNDO") {
        // Silently inform Coding AI on the candidate's next prompt that hunks were reverted
        await prisma.interviewSession.update({
          where: { id: latest.id },
          data: {
            pendingAiReviewNote: `The candidate reverted ${evt.count} AI-suggested diff hunk(s) in ${evt.filePath}. Respect their current file contents and do not re-introduce rejected edits without explaining why.`,
          },
        });
      }

      await appendTimelineEvent({
        sessionId: latest.id,
        type: "AI_HUNK_REVIEWED",
        actorRole: "CANDIDATE",
        visibility: "INTERVIEWER_ONLY",
        payload: {
          messageId: evt.messageId,
          filePath: evt.filePath,
          action: evt.action,
          count: evt.count,
        },
      });
      return Response.json({ ok: true });
    }

    await appendTimelineEvent({
      sessionId: latest.id,
      type: "INTEGRITY_SIGNAL",
      actorRole: "CANDIDATE",
      visibility: "INTERVIEWER_ONLY",
      payload: {
        signal: evt.signal,
        detail: evt.detail ?? null,
      },
    });
    return Response.json({ ok: true });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Invalid event payload" },
      { status: 400 }
    );
  }
}
