import { z } from "zod";
import {
  assertCandidateCanWritePath,
  buildRevealedWorkspaceBaseline,
  getProtectedUnrevealedPhaseFiles,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
} from "@ais/shared";
import { appendTimelineEventInTx, broadcastTimelineEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  createWorkspaceSnapshot,
  createWorkspaceSnapshotInTx,
  requireCandidateSession,
} from "@/lib/session-service";

// Candidate-authored workspace limits paired with the 256 KiB ExercisePackage archive cap:
// 256 KiB (all official starter/phases/tests + runner + editable +512 B block rounding) +
// 550 KB candidate additions + 50 candidate files * 2,560 B max tar overhead + 1,024 B EOF
// <= 941,168 B < 1,048,576 B (1 MiB K8s ConfigMap limit).
const MAX_WORKSPACE_FILES = 50;
const MAX_WORKSPACE_TOTAL_BYTES = 550_000;
const MAX_K8S_SAFE_WORKSPACE_BYTES = 850_000;

const SaveFileSchema = z.object({
  path: z.string().min(1).max(200),
  content: z.string().max(500_000),
  createSnapshot: z.boolean().optional(),
  createOnly: z.boolean().optional(),
  source: z.enum(["MANUAL", "AI_APPLY", "AI_UNDO"]).optional(),
  applyAttributions: z
    .array(
      z.object({
        clientApplyId: z.string().min(1).max(64),
        messageId: z.string().min(1).max(64),
        linesInserted: z.number().int().min(0),
        mode: z.enum(["REPLACE_FILE", "REPLACE_SELECTION"]).default("REPLACE_FILE"),
      })
    )
    .max(100)
    .optional(),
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

    const revealedIds = new Set(JSON.parse(latest.revealedPhaseIdsJson || "[]") as string[]);
    const unrevealedPhaseFiles = getProtectedUnrevealedPhaseFiles(
      problemSnapshot.starterFiles,
      problemSnapshot.hiddenPhases ?? [],
      revealedIds
    );

    const existingWorkspaceRows = await prisma.workspaceFile.findMany({
      where: { sessionId: latest.id },
      select: { path: true },
    });
    const allPhaseFiles = (problemSnapshot.hiddenPhases ?? []).flatMap((ph) => ph.files);
    const safePath = assertCandidateCanWritePath(
      body.path,
      [
        ...problemSnapshot.starterFiles,
        ...problemSnapshot.visibleTests.map((t) => ({ ...t, readOnly: true })),
      ],
      problemSnapshot.hiddenTests,
      unrevealedPhaseFiles,
      [
        ...existingWorkspaceRows.map((r) => r.path),
        ...allPhaseFiles.map((f) => f.path),
      ]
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
      const freshSession = await tx.interviewSession.findUnique({
        where: { id: latest.id },
        select: { revealedPhaseIdsJson: true },
      });
      const freshRevealedIds = new Set(
        JSON.parse(freshSession?.revealedPhaseIdsJson || "[]") as string[]
      );
      const freshUnrevealedPhaseFiles = getProtectedUnrevealedPhaseFiles(
        problemSnapshot.starterFiles,
        problemSnapshot.hiddenPhases ?? [],
        freshRevealedIds
      );
      const allCurrentFiles = await tx.workspaceFile.findMany({
        where: { sessionId: latest.id },
        select: { path: true, content: true, readOnly: true },
      });
      // Re-validate path collision INSIDE the locked transaction against live workspace rows
      // so concurrent creates of `util` and `util/a.ts` cannot both succeed.
      assertCandidateCanWritePath(
        safePath,
        [
          ...problemSnapshot.starterFiles,
          ...problemSnapshot.visibleTests.map((t) => ({ ...t, readOnly: true })),
        ],
        problemSnapshot.hiddenTests,
        freshUnrevealedPhaseFiles,
        [
          ...allCurrentFiles.map((r) => r.path),
          ...allPhaseFiles.map((f) => f.path),
        ]
      );
      const existingFile = allCurrentFiles.find((f) => f.path === safePath) ?? null;
      if (existingFile?.readOnly) {
        return { kind: "READ_ONLY" as const };
      }
      if (body.createOnly && existingFile) {
        return { kind: "ALREADY_EXISTS" as const };
      }
      // Quota enforcement applies only to candidate-authored additions and accounts ONLY for
      // official editable files already introduced into the workspace (starter + revealed phases).
      // Excluding unrevealed phases prevents candidates from consuming unrevealed phase allowance
      // before reveal (and avoids leaking unrevealed phase sizes in 413 messages).
      const revealedOfficialEditableFiles = [
        ...problemSnapshot.starterFiles.filter((f) => !f.readOnly),
        ...(problemSnapshot.hiddenPhases ?? [])
          .filter((ph) => freshRevealedIds.has(ph.id))
          .flatMap((ph) => ph.files)
          .filter((f) => !f.readOnly),
      ];
      const revealedOfficialEditablePaths = new Set<string>(
        revealedOfficialEditableFiles.map((f) => f.path)
      );
      const revealedBaselineBytesByPath = new Map<string, number>();
      for (const f of revealedOfficialEditableFiles) {
        const bytes = Buffer.byteLength(f.content, "utf8");
        const prev = revealedBaselineBytesByPath.get(f.path) ?? 0;
        if (bytes > prev) revealedBaselineBytesByPath.set(f.path, bytes);
      }
      const revealedOfficialBaselineBytes = Array.from(
        revealedBaselineBytesByPath.values()
      ).reduce((sum, b) => sum + b, 0);

      const editableFiles = allCurrentFiles.filter((f) => !f.readOnly);
      if (!existingFile && !revealedOfficialEditablePaths.has(safePath)) {
        const candidateCreatedCount = editableFiles.filter(
          (f) => !revealedOfficialEditablePaths.has(f.path)
        ).length;
        if (candidateCreatedCount + 1 > MAX_WORKSPACE_FILES) {
          return {
            kind: "LIMIT_EXCEEDED" as const,
            reason: `Workspace cannot exceed ${MAX_WORKSPACE_FILES} candidate-created files.`,
          };
        }
      }
      const currentTotalBytes = editableFiles.reduce(
        (acc, f) => acc + Buffer.byteLength(f.content, "utf8"),
        0
      );
      const otherBytes = editableFiles
        .filter((f) => f.path !== safePath)
        .reduce((acc, f) => acc + Buffer.byteLength(f.content, "utf8"), 0);
      const nextTotalBytes = otherBytes + Buffer.byteLength(body.content, "utf8");
      // Cap total editable workspace within Kubernetes ConfigMap safety budget (850 KB),
      // while always allowing non-growing saves of existing files so submission never locks out.
      const effectiveTotalByteLimit = Math.min(
        MAX_K8S_SAFE_WORKSPACE_BYTES,
        revealedOfficialBaselineBytes + MAX_WORKSPACE_TOTAL_BYTES
      );
      if (nextTotalBytes > effectiveTotalByteLimit && nextTotalBytes > currentTotalBytes) {
        return {
          kind: "LIMIT_EXCEEDED" as const,
          reason: `Workspace editable content cannot exceed ${Math.round(effectiveTotalByteLimit / 1000)} KB.`,
        };
      }
      const changed = !existingFile || existingFile.content !== body.content;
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

      // Atomically validate and persist queued AI_CODE_APPLIED attributions BEFORE FILE_SAVED
      // so recovered manual edits stay chronologically ordered after AI_CODE_APPLIED for
      // postApplyEditCount, and invalid/non-ASSISTANT message references roll back cleanly.
      const applyEvts: Array<Awaited<ReturnType<typeof appendTimelineEventInTx>>> = [];
      let applySnapshotEvt: Awaited<ReturnType<typeof createWorkspaceSnapshotInTx>> | null = null;
      if (body.applyAttributions && body.applyAttributions.length > 0) {
        const priorApplyRows = await tx.timelineEvent.findMany({
          where: { sessionId: latest.id, type: "AI_CODE_APPLIED" },
          select: { payloadJson: true },
        });
        const recordedIds = new Set<string>();
        for (const r of priorApplyRows) {
          try {
            const p = JSON.parse(r.payloadJson || "{}") as { clientApplyId?: unknown };
            if (typeof p.clientApplyId === "string" && p.clientApplyId) {
              recordedIds.add(p.clientApplyId);
            }
          } catch {
            // ignore
          }
        }
        for (const attr of body.applyAttributions) {
          if (recordedIds.has(attr.clientApplyId)) continue;
          const updatedMsg = await tx.aiMessage.updateMany({
            where: { id: attr.messageId, sessionId: latest.id, role: "ASSISTANT" },
            data: { appliedCount: { increment: 1 } },
          });
          if (updatedMsg.count === 0) {
            throw new Error(`Invalid AI assistant message attribution reference: ${attr.messageId}`);
          }
          recordedIds.add(attr.clientApplyId);
          const applyEvt = await appendTimelineEventInTx(tx, {
            sessionId: latest.id,
            type: "AI_CODE_APPLIED",
            actorRole: "CANDIDATE",
            visibility: "INTERVIEWER_ONLY",
            payload: {
              clientApplyId: attr.clientApplyId,
              messageId: attr.messageId,
              filePath: safePath,
              linesInserted: attr.linesInserted,
              mode: attr.mode,
            },
          });
          applyEvts.push(applyEvt);
        }
        if (applyEvts.length > 0) {
          const postSaveFiles = allCurrentFiles.some((f) => f.path === safePath)
            ? allCurrentFiles.map((f) =>
                f.path === safePath ? { ...f, content: body.content } : f
              )
            : [...allCurrentFiles, { path: safePath, content: body.content, readOnly: false }];
          const snapshotBaseline = buildRevealedWorkspaceBaseline(
            problemSnapshot.starterFiles,
            problemSnapshot.hiddenPhases ?? [],
            Array.from(freshRevealedIds)
          );
          applySnapshotEvt = await createWorkspaceSnapshotInTx(
            tx,
            latest.id,
            "AI_APPLY",
            snapshotBaseline,
            postSaveFiles
          );
        }
      }

      const evt = changed
        ? await appendTimelineEventInTx(tx, {
            sessionId: latest.id,
            type: "FILE_SAVED",
            actorRole: "CANDIDATE",
            visibility: "INTERVIEWER_ONLY",
            payload: {
              path: safePath,
              bytes: body.content.length,
              ...(body.source ? { source: body.source } : {}),
            },
          })
        : null;

      return { kind: "SAVED" as const, row, evt, applyEvts, applySnapshotEvt };
    });

    if (saved.kind === "NOT_ACTIVE") {
      return Response.json(
        { error: "Interview session is no longer active and cannot be edited." },
        { status: 409 }
      );
    }
    if (saved.kind === "READ_ONLY") {
      return Response.json(
        { error: `Cannot modify protected path: ${safePath}` },
        { status: 403 }
      );
    }
    if (saved.kind === "ALREADY_EXISTS") {
      return Response.json(
        { error: `File already exists: ${safePath}` },
        { status: 409 }
      );
    }
    if (saved.kind === "LIMIT_EXCEEDED") {
      return Response.json({ error: saved.reason }, { status: 413 });
    }

    for (const applyEvt of saved.applyEvts) {
      broadcastTimelineEvent(applyEvt);
    }
    if (saved.applySnapshotEvt) {
      broadcastTimelineEvent(saved.applySnapshotEvt);
    }
    if (saved.evt) {
      broadcastTimelineEvent(saved.evt);
    }

    if (!saved.applySnapshotEvt && body.createSnapshot) {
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
