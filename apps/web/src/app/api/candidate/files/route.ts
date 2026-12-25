import { z } from "zod";
import {
  assertCandidateCanWritePath,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
} from "@ais/shared";
import { appendTimelineEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  createWorkspaceSnapshot,
  requireCandidateSession,
} from "@/lib/session-service";

const SaveFileSchema = z.object({
  path: z.string().min(1).max(200),
  content: z.string().max(500_000),
  createSnapshot: z.boolean().optional(),
});

export async function PUT(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const latest = await checkAndEnforceTimeout(auth.session.id);
  if (!latest || latest.status !== "ACTIVE") {
    return Response.json(
      { error: "Interview session is not active and cannot be edited." },
      { status: 409 }
    );
  }

  try {
    const body = SaveFileSchema.parse(await req.json());
    const problemSnapshot = parseJsonWithSchema(
      latest.problemSnapshotJson,
      ProblemSnapshotSchema
    );

    // Stage 3 DV-01: enforce strict path sanitization + protect hidden tests & read-only files
    const safePath = assertCandidateCanWritePath(
      body.path,
      problemSnapshot.starterFiles,
      problemSnapshot.hiddenTests
    );

    const saved = await prisma.workspaceFile.upsert({
      where: { sessionId_path: { sessionId: latest.id, path: safePath } },
      update: { content: body.content },
      create: {
        sessionId: latest.id,
        path: safePath,
        content: body.content,
        readOnly: false,
      },
    });

    await appendTimelineEvent({
      sessionId: latest.id,
      type: "FILE_SAVED",
      actorRole: "CANDIDATE",
      visibility: "INTERVIEWER_ONLY",
      payload: { path: safePath, bytes: body.content.length },
    });

    if (body.createSnapshot) {
      await createWorkspaceSnapshot(latest.id, "PERIODIC");
    }

    return Response.json({
      file: {
        path: saved.path,
        updatedAt: saved.updatedAt.toISOString(),
      },
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to save file" },
      { status: 400 }
    );
  }
}
