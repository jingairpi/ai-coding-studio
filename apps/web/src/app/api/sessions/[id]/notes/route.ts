import { z } from "zod";
import { requireStaff } from "@/lib/auth";
import { appendTimelineEvent } from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";

const NoteSchema = z.object({
  content: z.string().min(1).max(3000),
  rubricDimensionKey: z.string().max(64).optional().nullable(),
});

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  try {
    const body = NoteSchema.parse(await req.json());
    const session = await prisma.interviewSession.findUnique({ where: { id } });
    if (!session) return Response.json({ error: "Session not found" }, { status: 404 });
    if (auth.staff.role !== "ADMIN" && session.interviewerId !== auth.staff.userId) {
      return Response.json(
        { error: "Only the assigned interviewer or an admin can add notes to this session" },
        { status: 403 }
      );
    }

    const elapsedSec = session.startedAt
      ? Math.max(0, Math.round((Date.now() - session.startedAt.getTime()) / 1000))
      : 0;

    const note = await prisma.interviewerNote.create({
      data: {
        sessionId: id,
        authorId: auth.staff.userId,
        elapsedSec,
        rubricDimensionKey: body.rubricDimensionKey || null,
        content: body.content.trim(),
      },
      include: { author: { select: { id: true, name: true } } },
    });

    await appendTimelineEvent({
      sessionId: id,
      type: "NOTE_ADDED",
      actorRole: auth.staff.role,
      visibility: "INTERVIEWER_ONLY",
      payload: {
        noteId: note.id,
        elapsedSec,
        rubricDimensionKey: note.rubricDimensionKey,
      },
    });

    return Response.json(
      {
        note: {
          id: note.id,
          elapsedSec: note.elapsedSec,
          rubricDimensionKey: note.rubricDimensionKey,
          content: note.content,
          author: note.author,
          createdAt: note.createdAt.toISOString(),
        },
      },
      { status: 201 }
    );
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to save note" },
      { status: 400 }
    );
  }
}
