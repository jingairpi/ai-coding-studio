import { parseJsonWithSchema, ProblemSnapshotSchema, type CodeFile } from "@ais/shared";
import { executeInSandbox } from "@ais/sandbox";
import { appendTimelineEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  createWorkspaceSnapshot,
  requireCandidateSession,
} from "@/lib/session-service";

export async function POST() {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const latest = await checkAndEnforceTimeout(auth.session.id);
  if (!latest || latest.status !== "ACTIVE") {
    return Response.json(
      { error: "Interview session is not active." },
      { status: 409 }
    );
  }

  const problemSnapshot = parseJsonWithSchema(latest.problemSnapshotJson, ProblemSnapshotSchema);
  const files = await prisma.workspaceFile.findMany({ where: { sessionId: latest.id } });
  const workspaceFiles: CodeFile[] = files.map((f) => ({
    path: f.path,
    content: f.content,
    readOnly: f.readOnly,
  }));

  await createWorkspaceSnapshot(latest.id, "RUN");
  await appendTimelineEvent({
    sessionId: latest.id,
    type: "RUN_STARTED",
    actorRole: "CANDIDATE",
    visibility: "INTERVIEWER_ONLY",
    payload: { kind: "VISIBLE", language: problemSnapshot.language },
  });

  // Only visible tests are mounted during candidate runs (never hiddenTests)
  const result = await executeInSandbox({
    language: problemSnapshot.language,
    workspaceFiles,
    testFiles: problemSnapshot.visibleTests,
  });

  const evt = await appendTimelineEvent({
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
    },
  });

  const runRecord = await prisma.executionRun.create({
    data: {
      sessionId: latest.id,
      seq: evt.seq,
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
      testCasesJson: JSON.stringify(result.testCases),
    },
  });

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
      createdAt: runRecord.createdAt.toISOString(),
    },
  });
}
