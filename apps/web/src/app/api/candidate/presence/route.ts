import { z } from "zod";
import { emitEphemeralSessionEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import { requireCandidateSession } from "@/lib/session-service";

const PresenceSchema = z.object({
  activeFilePath: z.string().max(200).optional().nullable(),
});

export async function POST(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  try {
    const body = PresenceSchema.parse(await req.json());
    const nextFile = body.activeFilePath?.trim() || null;
    const prevFile = auth.session.candidateActiveFile;

    await prisma.interviewSession.update({
      where: { id: auth.session.id },
      data: {
        candidateLastSeenAt: new Date(),
        ...(nextFile !== null ? { candidateActiveFile: nextFile } : {}),
      },
    });

    // Ephemeral presence update: instant Follow Candidate sync without bloating TimelineEvent
    if (nextFile && nextFile !== prevFile) {
      emitEphemeralSessionEvent(auth.session.id, {
        type: "PRESENCE",
        payload: { activeFilePath: nextFile },
      });
    }

    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false }, { status: 400 });
  }
}
