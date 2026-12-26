import { z } from "zod";
import { emitEphemeralSessionEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import { checkAndEnforceTimeout, requireCandidateSession } from "@/lib/session-service";

const PresenceSchema = z.object({
  activeFilePath: z.string().max(200).optional().nullable(),
});

export async function POST(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  // Enforce server-side timer expiration even when both participants sit idle on the page
  await checkAndEnforceTimeout(auth.session.id);

  try {
    const body = PresenceSchema.parse(await req.json());
    const nextFile = body.activeFilePath?.trim() || null;
    const prevFile = auth.session.candidateActiveFile;
    const prevSeenMs = auth.session.candidateLastSeenAt?.getTime() ?? 0;
    const wasOffline = !prevSeenMs || Date.now() - prevSeenMs >= 20_000;

    await prisma.interviewSession.update({
      where: { id: auth.session.id },
      data: {
        candidateLastSeenAt: new Date(),
        ...(nextFile !== null ? { candidateActiveFile: nextFile } : {}),
      },
    });

    // Ephemeral presence update on file change OR offline->online reconnect
    if ((nextFile && nextFile !== prevFile) || wasOffline) {
      emitEphemeralSessionEvent(auth.session.id, {
        type: "PRESENCE",
        payload: { activeFilePath: nextFile ?? prevFile, online: true },
      });
    }

    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false }, { status: 400 });
  }
}
