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
  createOnly: z.boolean().optional(),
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

    const starterPaths = new Set(problemSnapshot.starterFiles.map((f) => f.path));
    const revealedIds = new Set(JSON.parse(latest.revealedPhaseIdsJson || "[]") as string[]);
    const unrevealedPhaseFiles = (problemSnapshot.hiddenPhases ?? [])
      .filter((ph) => !revealedIds.has(ph.id))
      .flatMap((ph) => ph.files)
      .filter((f) => !starterPaths.has(f.path));

    const safePath = assertCandidateCanWritePath(
      body.path,
      problemSnapshot.starterFiles,
      problemSnapshot.hiddenTests,
      unrevealedPhaseFiles
    );

    const saved = await prisma.$transaction(async (tx) => {
      // Acquire row-level write lock on InterviewSession so PostgreSQL serializes
      // concurrent file saves against submission freeze on the exact same session row.
      const activeLock = await tx.interviewSession.updateMany({
        where: {
          id: latest.id,
          status: "ACTIVE",
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        data: { updatedAt: new Date() },
      });
      if (activeLock.count === 0) {
        return { kind: "NOT_ACTIVE" as const };
      }
      const existingFile = await tx.workspaceFile.findUnique({
        where: { sessionId_path: { sessionId: latest.id, path: safePath } },
        select: { readOnly: true },
      });
      if (existingFile?.readOnly) {
        return { kind: "READ_ONLY" as const };
      }
      if (body.createOnly && existingFile) {
        return { kind: "ALREADY_EXISTS" as const };
      }
      const row = await tx.workspaceFile.upsert({
        where: { sessionId_path: { sessionId: latest.id, path: safePath } },
        update: { content: body.content },
        create: {
          sessionId: latest.id,
          path: safePath,
          content: body.content,
          readOnly: false,
        },
      });
      return { kind: "SAVED" as const, row };
    });

    if (saved.kind === "NOT_ACTIVE") {
      return Response.json(
        { error: "Interview session is no longer active and cannot be edited." },
        { status: 409 }
      );
    }
    if (saved.kind === "READ_ONLY") {
      return Response.json(
        { error: `Cannot modify read-only file: ${safePath}` },
        { status: 403 }
      );
    }
    if (saved.kind === "ALREADY_EXISTS") {
      return Response.json(
        { error: `File already exists: ${safePath}` },
        { status: 409 }
      );
    }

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
        path: saved.row.path,
        updatedAt: saved.row.updatedAt.toISOString(),
      },
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to save file" },
      { status: 400 }
    );
  }
}
