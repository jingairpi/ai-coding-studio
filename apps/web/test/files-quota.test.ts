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
      findUnique: vi.fn(async () => ({ revealedPhaseIdsJson: s.revealedPhaseIdsJson })),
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
    $transaction: vi.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
  },
}));

vi.mock("@/lib/event-bus", () => ({
  appendTimelineEvent: vi.fn(async () => undefined),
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
}));

import { PUT as saveFilePUT } from "../src/app/api/candidate/files/route.ts";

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

  it("allows saving existing starter and revealed phase files when official editable files exceed 50", async () => {
    const resStarter = await saveFilePUT(
      new Request("http://localhost/api/candidate/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "src/mod_0.py", content: "VAL = 99\n" }),
      })
    );
    expect(resStarter.status).toBe(200);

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
});
