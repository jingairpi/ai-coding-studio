import {
  parseJsonWithSchema,
  ProblemSnapshotSchema,
  sanitizeTestNameFilter,
  type CodeFile,
} from "@ais/shared";
import { executeInSandbox } from "@ais/sandbox";
import {
  appendTimelineEvent,
  appendTimelineEventInTx,
  broadcastTimelineEvent,
} from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  createWorkspaceSnapshot,
  requireCandidateSession,
} from "@/lib/session-service";

const globalForRuns = globalThis as unknown as {
  __aisActiveRuns?: Set<string>;
};

function getActiveRuns(): Set<string> {
  if (!globalForRuns.__aisActiveRuns) {
    globalForRuns.__aisActiveRuns = new Set();
  }
  return globalForRuns.__aisActiveRuns;
}

export async function POST(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const activeRuns = getActiveRuns();
  if (activeRuns.has(auth.session.id)) {
    return Response.json(
      { error: "A test execution is already in progress for this session. Please wait for it to finish." },
      { status: 409 }
    );
  }
  activeRuns.add(auth.session.id);

  try {
  const latest = await checkAndEnforceTimeout(auth.session.id);
  if (!latest || latest.status !== "ACTIVE") {
    return Response.json(
      { error: "Interview session is not active." },
      { status: 409 }
    );
  }

  let testNameFilter: string | undefined;
  try {
    const raw = await req.text();
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as { testNameFilter?: string };
      testNameFilter = sanitizeTestNameFilter(parsed.testNameFilter);
    }
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Invalid test run request" },
      { status: 400 }
    );
  }

  const problemSnapshot = parseJsonWithSchema(latest.problemSnapshotJson, ProblemSnapshotSchema);
  // Read files and revealedPhaseIds together in one Serializable transaction so an intervening
  // phase reveal cannot add files to the RUN snapshot baseline without matching workspaceFiles.
  const { workspaceFiles, revealedPhaseIds } = await prisma.$transaction(
    async (tx) => {
      const [sessRow, files] = await Promise.all([
        tx.interviewSession.findUnique({
          where: { id: latest.id },
          select: { revealedPhaseIdsJson: true },
        }),
        tx.workspaceFile.findMany({ where: { sessionId: latest.id } }),
      ]);
      return {
        workspaceFiles: files.map((f) => ({
          path: f.path,
          content: f.content,
          readOnly: f.readOnly,
        })) as CodeFile[],
        revealedPhaseIds: JSON.parse(sessRow?.revealedPhaseIdsJson || "[]") as string[],
      };
    },
    { isolationLevel: "Serializable" }
  );

  await createWorkspaceSnapshot(latest.id, "RUN", workspaceFiles, revealedPhaseIds);
  await appendTimelineEvent({
    sessionId: latest.id,
    type: "RUN_STARTED",
    actorRole: "CANDIDATE",
    visibility: "INTERVIEWER_ONLY",
    payload: {
      kind: "VISIBLE",
      language: problemSnapshot.language,
      ...(testNameFilter ? { testNameFilter } : {}),
    },
  });

  // Only visible tests are mounted during candidate runs (never hiddenTests)
  const result = await executeInSandbox({
    language: problemSnapshot.language,
    workspaceFiles,
    testFiles: problemSnapshot.visibleTests,
    testNameFilter,
  });

  const { evt, runRecord } = await prisma.$transaction(async (tx) => {
    const completedEvt = await appendTimelineEventInTx(tx, {
      sessionId: latest.id,
      type: "RUN_COMPLETED",
      actorRole: "CANDIDATE",
      visibility: "INTERVIEWER_ONLY",
      payload: {
        kind: "VISIBLE",
        status: result.status,
        passedCount: result.passedCount,
        totalCount: result.totalCount,
        durationMs: result.durationMs,
        sandboxMode: result.sandboxMode,
        ...(testNameFilter ? { testNameFilter } : {}),
      },
    });

    const createdRun = await tx.executionRun.create({
      data: {
        sessionId: latest.id,
        seq: completedEvt.seq,
        kind: "VISIBLE",
        language: problemSnapshot.language,
        sandboxMode: result.sandboxMode,
        status: result.status,
        passedCount: result.passedCount,
        totalCount: result.totalCount,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
        testNameFilter: testNameFilter ?? null,
        testCasesJson: JSON.stringify(result.testCases),
      },
    });

    return { evt: completedEvt, runRecord: createdRun };
  });

  broadcastTimelineEvent(evt);

  return Response.json({
    run: {
      id: runRecord.id,
      seq: runRecord.seq,
      status: runRecord.status,
      sandboxMode: runRecord.sandboxMode,
      passedCount: runRecord.passedCount,
      totalCount: runRecord.totalCount,
      exitCode: runRecord.exitCode,
      durationMs: runRecord.durationMs,
      stdout: runRecord.stdout,
      stderr: runRecord.stderr,
      testCases: result.testCases,
      testNameFilter: testNameFilter ?? null,
      createdAt: runRecord.createdAt.toISOString(),
    },
  });
  } finally {
    activeRuns.delete(auth.session.id);
  }
}
