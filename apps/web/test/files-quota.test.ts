import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, txMock } = vi.hoisted(() => {
  const s = {
    sessionId: "sess-files-quota",
    problemSnapshotJson: "",
    revealedPhaseIdsJson: "[]",
    files: [] as Array<{ path: string; content: string; readOnly: boolean; updatedAt: Date }>,
  };

  const tx = {
    interviewSession: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async () => ({ lastSeq: 1 })),
      findUnique: vi.fn(async () => ({ revealedPhaseIdsJson: s.revealedPhaseIdsJson })),
    },
    aiMessage: {
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    timelineEvent: {
      findMany: vi.fn(async () => [] as Array<{ payloadJson: string }>),
      create: vi.fn(async () => ({
        id: "evt-1",
        sessionId: s.sessionId,
        seq: 1,
        type: "FILE_SAVED",
        actorRole: "CANDIDATE",
        visibility: "INTERVIEWER_ONLY",
        createdAt: new Date(),
      })),
    },
    workspaceFile: {
      findMany: vi.fn(async () => s.files.map((f) => ({ path: f.path, content: f.content, readOnly: f.readOnly }))),
      upsert: vi.fn(async (args: { where: { sessionId_path: { path: string } }; update: { content: string }; create: { path: string; content: string; readOnly: boolean } }) => {
        const path = args.where.sessionId_path.path;
        const now = new Date();
        const existing = s.files.find((f) => f.path === path);
        if (existing) {
          existing.content = args.update.content;
          existing.updatedAt = now;
          return existing;
        }
        const created = { path, content: args.create.content, readOnly: args.create.readOnly, updatedAt: now };
        s.files.push(created);
        return created;
      }),
    },
  };

  return { state: s, txMock: tx };
});

vi.mock("@/lib/prisma", () => ({
  ensureDbReady: vi.fn(async () => undefined),
  prisma: {
    workspaceFile: txMock.workspaceFile,
    aiMessage: txMock.aiMessage,
    interviewSession: txMock.interviewSession,
    $transaction: vi.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
  },
}));

vi.mock("@/lib/event-bus", () => ({
  appendTimelineEvent: vi.fn(async () => undefined),
  appendTimelineEventInTx: vi.fn(async () => ({
    id: "evt-1",
    sessionId: state.sessionId,
    seq: 1,
    type: "FILE_SAVED",
    actorRole: "CANDIDATE",
    visibility: "INTERVIEWER_ONLY",
    payload: {},
    createdAt: new Date().toISOString(),
  })),
  broadcastTimelineEvent: vi.fn(),
}));

vi.mock("@/lib/session-service", () => ({
  requireCandidateSession: vi.fn(async () => ({ session: { id: state.sessionId } })),
  checkAndEnforceTimeout: vi.fn(async () => ({
    id: state.sessionId,
    status: "ACTIVE",
    problemSnapshotJson: state.problemSnapshotJson,
    revealedPhaseIdsJson: state.revealedPhaseIdsJson,
  })),
  createWorkspaceSnapshot: vi.fn(async () => undefined),
  createWorkspaceSnapshotInTx: vi.fn(async () => ({
    id: "evt-snap",
    sessionId: state.sessionId,
    seq: 2,
    type: "SNAPSHOT_CREATED",
    actorRole: "SYSTEM",
    visibility: "INTERVIEWER_ONLY",
    payload: { trigger: "AI_APPLY" },
    createdAt: new Date().toISOString(),
  })),
}));

import { PUT as saveFilePUT } from "../src/app/api/candidate/files/route.ts";
import { POST as candidateEventPOST } from "../src/app/api/candidate/events/route.ts";
import { appendTimelineEventInTx, broadcastTimelineEvent } from "@/lib/event-bus";
import { createWorkspaceSnapshotInTx } from "@/lib/session-service";

describe("apps/web — PUT /api/candidate/files quota with revealed editable phases", () => {
  beforeEach(() => {
    const starterFiles = Array.from({ length: 50 }, (_, i) => ({
      path: `src/mod_${i}.py`,
      content: `VAL = ${i}\n`,
      readOnly: false,
    }));
    const hiddenPhases = [
      {
        id: "phase-2",
        title: "Phase 2",
        files: [{ path: "src/phase2_extra.py", content: "EXTRA = 1\n", readOnly: false }],
      },
    ];
    state.problemSnapshotJson = JSON.stringify({
      title: "Large Multi-File Task",
      slug: "large-multi-file",
      descriptionMd: "# Large Multi-File Task\nEdit existing modules and phase 2.",
      language: "python",
      difficulty: "HARD",
      version: 1,
      starterFiles,
      visibleTests: [{ path: "tests/test_vis.py", content: "pass", readOnly: true }],
      hiddenTests: [{ path: "tests/test_hid.py", content: "pass", readOnly: true }],
      hiddenPhases,
    });
    state.revealedPhaseIdsJson = JSON.stringify(["phase-2"]);
    state.files = [
      ...starterFiles.map((f) => ({ ...f, updatedAt: new Date() })),
      { path: "src/phase2_extra.py", content: "EXTRA = 1\n", readOnly: false, updatedAt: new Date() },
    ];
  });

  it("allows saving existing starter and revealed phase files when official editable files exceed 50 and writes FILE_SAVED inside the transaction only on content change", async () => {
    vi.mocked(appendTimelineEventInTx).mockClear();
    vi.mocked(broadcastTimelineEvent).mockClear();

    const resStarter = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "src/mod_0.py", content: "VAL = 99\n", source: "MANUAL" }),
      })
    );
    expect(resStarter.status).toBe(200);
    expect(appendTimelineEventInTx).toHaveBeenCalledTimes(1);
    expect(appendTimelineEventInTx).toHaveBeenCalledWith(
      txMock,
      expect.objectContaining({
        type: "FILE_SAVED",
        payload: expect.objectContaining({ path: "src/mod_0.py", source: "MANUAL" }),
      })
    );
    expect(broadcastTimelineEvent).toHaveBeenCalledTimes(1);

    // Unchanged save must skip redundant FILE_SAVED timeline event
    const resUnchanged = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "src/mod_0.py", content: "VAL = 99\n", source: "MANUAL" }),
      })
    );
    expect(resUnchanged.status).toBe(200);
    expect(appendTimelineEventInTx).toHaveBeenCalledTimes(1);

    // Transactional applyAttributions records overlapping applies BEFORE FILE_SAVED (preserving
    // postApplyEditCount chronology), creates the AI_APPLY snapshot inside the tx, and deduplicates by clientApplyId
    txMock.aiMessage.updateMany.mockClear();
    vi.mocked(appendTimelineEventInTx).mockClear();
    vi.mocked(createWorkspaceSnapshotInTx).mockClear();
    txMock.timelineEvent.findMany.mockResolvedValueOnce([]);
    const resApply = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "src/mod_0.py",
          content: "VAL = 100\n",
          source: "MANUAL",
          applyAttributions: [
            { clientApplyId: "apply-a", messageId: "msg-1", linesInserted: 1 },
            { clientApplyId: "apply-b", messageId: "msg-2", linesInserted: 1 },
          ],
        }),
      })
    );
    expect(resApply.status).toBe(200);
    expect(txMock.aiMessage.updateMany).toHaveBeenCalledTimes(2);
    expect(txMock.aiMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "msg-1", sessionId: state.sessionId, role: "ASSISTANT" },
      })
    );
    expect(createWorkspaceSnapshotInTx).toHaveBeenCalledTimes(1);
    const recordedEventTypes = vi
      .mocked(appendTimelineEventInTx)
      .mock.calls.map((c) => c[1].type);
    expect(recordedEventTypes).toEqual(["AI_CODE_APPLIED", "AI_CODE_APPLIED", "FILE_SAVED"]);

    // Invalid / non-ASSISTANT messageId attribution MUST fail with 400 and never record events
    txMock.aiMessage.updateMany.mockResolvedValueOnce({ count: 0 });
    txMock.timelineEvent.findMany.mockResolvedValueOnce([]);
    vi.mocked(appendTimelineEventInTx).mockClear();
    const resInvalidAttr = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "src/mod_0.py",
          content: "VAL = 102\n",
          source: "MANUAL",
          applyAttributions: [
            { clientApplyId: "apply-bad", messageId: "nonexistent-or-user-msg", linesInserted: 1 },
          ],
        }),
      })
    );
    expect(resInvalidAttr.status).toBe(400);
    expect(appendTimelineEventInTx).not.toHaveBeenCalled();

    // Re-submitting already-recorded clientApplyId is idempotently ignored
    txMock.aiMessage.updateMany.mockClear();
    txMock.timelineEvent.findMany.mockResolvedValueOnce([
      { payloadJson: JSON.stringify({ clientApplyId: "apply-a" }) },
    ]);
    const resDupApply = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "src/mod_0.py",
          content: "VAL = 101\n",
          source: "MANUAL",
          applyAttributions: [
            { clientApplyId: "apply-a", messageId: "msg-1", linesInserted: 1 },
          ],
        }),
      })
    );
    expect(resDupApply.status).toBe(200);
    expect(txMock.aiMessage.updateMany).not.toHaveBeenCalled();

    // 25 queued applies commit in ONE atomic PUT strictly before FILE_SAVED MANUAL (preserving chronology)
    txMock.aiMessage.updateMany.mockClear();
    vi.mocked(appendTimelineEventInTx).mockClear();
    txMock.timelineEvent.findMany.mockResolvedValueOnce([]);
    const twentyFiveApplies = Array.from({ length: 25 }, (_, i) => ({
      clientApplyId: `bulk-${i}`,
      messageId: `msg-${i}`,
      linesInserted: 1,
    }));
    const resBulk = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "src/mod_0.py",
          content: "VAL = 200\n",
          source: "MANUAL",
          applyAttributions: twentyFiveApplies,
        }),
      })
    );
    expect(resBulk.status).toBe(200);
    expect(txMock.aiMessage.updateMany).toHaveBeenCalledTimes(25);
    const bulkTypes = vi.mocked(appendTimelineEventInTx).mock.calls.map((c) => c[1].type);
    expect(bulkTypes.slice(0, 25).every((t) => t === "AI_CODE_APPLIED")).toBe(true);
    expect(bulkTypes[25]).toBe("FILE_SAVED");

    // Legacy standalone POST /api/candidate/events AI_CODE_APPLIED bypass is rejected (400)
    const legacyBypass = await candidateEventPOST(
      new Request("http://localhost/api/candidate/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "AI_CODE_APPLIED",
          messageId: "fake-id",
          filePath: "src/mod_0.py",
          linesInserted: 1,
        }),
      })
    );
    expect(legacyBypass.status).toBe(400);

    // AI_HUNK_REVIEWED rejects invalid / non-ASSISTANT message references (400)
    txMock.aiMessage.updateMany.mockResolvedValueOnce({ count: 0 });
    const badHunkReview = await candidateEventPOST(
      new Request("http://localhost/api/candidate/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "AI_HUNK_REVIEWED",
          messageId: "user-msg-id",
          filePath: "src/mod_0.py",
          action: "KEEP",
          count: 1,
        }),
      })
    );
    expect(badHunkReview.status).toBe(400);

    const resPhase = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "src/phase2_extra.py", content: "EXTRA = 42\n" }),
      })
    );
    expect(resPhase.status).toBe(200);

    // Candidate can still create up to 50 candidate-authored files, and the 51st is blocked with 413
    for (let i = 0; i < 50; i += 1) {
      state.files.push({
        path: `candidate/extra_${i}.py`,
        content: "x = 1\n",
        readOnly: false,
        updatedAt: new Date(),
      });
    }
    const resOverLimit = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "candidate/extra_50.py", content: "x = 2\n" }),
      })
    );
    expect(resOverLimit.status).toBe(413);
  });

  it("excludes unrevealed phase bytes before reveal, allows saves after reveal, and guarantees K8s 1 MiB ConfigMap fit", async () => {
    const starter = [{ path: "app.py", content: "a".repeat(1000), readOnly: false }];
    const phase2Content = "p".repeat(100_000);
    state.problemSnapshotJson = JSON.stringify({
      title: "Byte Budget Task",
      slug: "byte-budget-task",
      descriptionMd: "# Byte Budget Task\nCheck before and after reveal near byte limit.",
      language: "python",
      difficulty: "MEDIUM",
      version: 1,
      starterFiles: starter,
      visibleTests: [{ path: "tests/test_vis.py", content: "pass", readOnly: true }],
      hiddenTests: [{ path: "tests/test_hid.py", content: "pass", readOnly: true }],
      hiddenPhases: [
        {
          id: "phase-2",
          title: "Phase 2",
          files: [{ path: "phase2.py", content: phase2Content, readOnly: false }],
        },
      ],
    });
    state.revealedPhaseIdsJson = "[]";
    state.files = [{ path: "app.py", content: starter[0].content, readOnly: false, updatedAt: new Date() }];

    // Before reveal: limit is 1 KB + 550 KB = 551 KB (does NOT include unrevealed 100 KB phase!)
    const c1 = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "cand1.py", content: "x".repeat(300_000) }),
      })
    );
    expect(c1.status).toBe(200);

    const c2TooBigBeforeReveal = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "cand2.py", content: "y".repeat(300_000) }),
      })
    );
    expect(c2TooBigBeforeReveal.status).toBe(413);
    const errBody = (await c2TooBigBeforeReveal.json()) as { error: string };
    expect(errBody.error).toContain("551 KB");

    // Candidate stays within pre-reveal budget (300 KB + 240 KB + 1 KB = 541 KB <= 551 KB)
    const c2Ok = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "cand2.py", content: "y".repeat(240_000) }),
      })
    );
    expect(c2Ok.status).toBe(200);

    // Interviewer reveals the 100 KB editable phase file -> workspace total is 641 KB <= 651 KB
    state.revealedPhaseIdsJson = JSON.stringify(["phase-2"]);
    state.files.push({
      path: "phase2.py",
      content: phase2Content,
      readOnly: false,
      updatedAt: new Date(),
    });

    // Saving unchanged starter file AND saving/editing newly revealed phase file BOTH succeed!
    const saveStarterAfter = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "app.py", content: starter[0].content }),
      })
    );
    expect(saveStarterAfter.status).toBe(200);

    const savePhaseAfter = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "phase2.py", content: phase2Content + "\n# edited\n" }),
      })
    );
    expect(savePhaseAfter.status).toBe(200);

    // K8s 850 KB backstop blocks growth past 850 KB even for legacy oversized baselines
    state.problemSnapshotJson = JSON.stringify({
      title: "Huge Baseline Task",
      slug: "huge-baseline-task",
      descriptionMd: "# Huge Baseline Task\nVerify K8s ConfigMap ceiling.",
      language: "python",
      difficulty: "MEDIUM",
      version: 1,
      starterFiles: [{ path: "app.py", content: "b".repeat(350_000), readOnly: false }],
      visibleTests: [{ path: "tests/test_vis.py", content: "pass", readOnly: true }],
      hiddenTests: [{ path: "tests/test_hid.py", content: "pass", readOnly: true }],
      hiddenPhases: [],
    });
    state.revealedPhaseIdsJson = "[]";
    state.files = [{ path: "app.py", content: "b".repeat(350_000), readOnly: false, updatedAt: new Date() }];

    const big1 = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "big1.py", content: "z".repeat(300_000) }),
      })
    );
    expect(big1.status).toBe(200);

    const overK8sCap = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "big2.py", content: "z".repeat(250_000) }),
      })
    );
    expect(overK8sCap.status).toBe(413);
  });
});
