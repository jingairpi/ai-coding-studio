import crypto from "node:crypto";
import { z } from "zod";
import { sha256Hex } from "@ais/ai";
import { getCandidateCookie, setCandidateCookie } from "@/lib/auth";
import { appendTimelineEvent } from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  loadLegacyRunFilterBySeq,
  toCandidateSessionDTO,
} from "@/lib/session-service";

const JoinSchema = z.object({
  inviteToken: z.string().min(8),
});

export async function POST(req: Request) {
  await ensureDbReady();
  try {
    const { inviteToken } = JoinSchema.parse(await req.json());
    const tokenHash = sha256Hex(inviteToken.trim());

    let session = await prisma.interviewSession.findUnique({
      where: { inviteTokenHash: tokenHash },
      include: { codingModel: true },
    });
    if (!session) {
      return Response.json({ error: "Invalid or expired interview invite link" }, { status: 404 });
    }

    const existingCookie = await getCandidateCookie();

    if (!session.candidateBindingHash) {
      // First visit: bind this browser session via HttpOnly cookie
      const nonce = crypto.randomBytes(24).toString("base64url");
      const bindingHash = sha256Hex(nonce);

      const claimed = await prisma.interviewSession.updateMany({
        where: { id: session.id, candidateBindingHash: null },
        data: {
          candidateBindingHash: bindingHash,
          ...(session.status === "SCHEDULED" ? { status: "LOBBY" } : {}),
        },
      });
      if (claimed.count === 0) {
        return Response.json(
          { error: "Invite link was just claimed by another browser session" },
          { status: 403 }
        );
      }
      await setCandidateCookie(session.id, nonce);
      if (session.status === "SCHEDULED") {
        await appendTimelineEvent({
          sessionId: session.id,
          type: "STATUS_CHANGED",
          actorRole: "CANDIDATE",
          visibility: "ALL",
          payload: { from: "SCHEDULED", to: "LOBBY" },
        });
      }
    } else {
      // Subsequent visit: verify same bound browser cookie
      if (
        !existingCookie ||
        existingCookie.sessionId !== session.id ||
        sha256Hex(existingCookie.nonce) !== session.candidateBindingHash
      ) {
        return Response.json(
          {
            error:
              "This invite link is already bound to another browser session. Contact your interviewer if you need the link reset.",
          },
          { status: 403 }
        );
      }
    }

    await checkAndEnforceTimeout(session.id);

    const hydrated = await prisma.$transaction(
      async (tx) => {
        const s = await tx.interviewSession.findUnique({
          where: { id: session!.id },
          include: { codingModel: true },
        });
        if (!s) return null;
        const files = await tx.workspaceFile.findMany({ where: { sessionId: s.id } });
        const aiMessages = await tx.aiMessage.findMany({
          where: { sessionId: s.id },
          orderBy: { seq: "asc" },
        });
        const visibleRuns = await tx.executionRun.findMany({
          where: { sessionId: s.id, kind: "VISIBLE" },
          orderBy: { seq: "desc" },
        });
        const legacyRunFilterBySeq = await loadLegacyRunFilterBySeq(tx, s.id, visibleRuns);
        return { s, files, aiMessages, visibleRuns, legacyRunFilterBySeq };
      },
      { isolationLevel: "Serializable" }
    );
    if (!hydrated) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }

    return Response.json({
      session: toCandidateSessionDTO(
        hydrated.s,
        hydrated.files,
        hydrated.aiMessages,
        hydrated.visibleRuns,
        hydrated.legacyRunFilterBySeq
      ),
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Unable to join interview" },
      { status: 400 }
    );
  }
}
