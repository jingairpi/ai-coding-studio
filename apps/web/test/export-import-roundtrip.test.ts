import { beforeEach, describe, expect, it, vi } from "vitest";

type MockProblemRow = {
  id: string;
  slug: string;
  title: string;
  descriptionMd: string;
  assistantContext: string;
  language: string;
  difficulty: string;
  defaultDurationMin: number;
  version: number;
  starterFilesJson: string;
  visibleTestsJson: string;
  hiddenTestsJson: string;
  hiddenPhasesJson: string;
  rubricJson: string;
  defaultCodingModelId: string | null;
  defaultSystemPrompt: string;
  defaultMaxAiTurns: number;
  defaultMaxAiTokens: number;
  createdAt: Date;
  updatedAt: Date;
  _count?: { sessions: number };
};

const { dbState, problemUpdateMock } = vi.hoisted(() => {
  const s = {
    row: null as MockProblemRow | null,
  };
  const updateMock = vi.fn(async () => s.row);
  return { dbState: s, problemUpdateMock: updateMock };
});

vi.mock("@/lib/auth", () => ({
  requireStaff: vi.fn(async () => ({
    staff: { userId: "admin-1", role: "ADMIN", name: "Admin" },
  })),
}));

vi.mock("@/lib/prisma", () => ({
  ensureDbReady: vi.fn(async () => undefined),
  prisma: {
    problem: {
      findUnique: vi.fn(async () => dbState.row),
      update: problemUpdateMock,
      create: vi.fn(async () => dbState.row),
    },
    modelProfile: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
    },
  },
}));

import { GET as exportProblemGET } from "../src/app/api/admin/problems/[id]/export/route.ts";
import { POST as importProblemPOST } from "../src/app/api/admin/problems/import/route.ts";

function makeValidProblemRow(overrides: Partial<MockProblemRow> = {}): MockProblemRow {
  const now = new Date("2026-01-01T00:00:00Z");
  return {
    id: "prob-1",
    slug: "portable-roundtrip-task",
    title: "Portable Roundtrip Task",
    descriptionMd: "# Portable Roundtrip Task\nImplement solve() cleanly.",
    assistantContext: "",
    language: "python",
    difficulty: "MEDIUM",
    defaultDurationMin: 45,
    version: 2,
    starterFilesJson: JSON.stringify([{ path: "app.py", content: "def solve(): return 1\n", readOnly: false }]),
    visibleTestsJson: JSON.stringify([{ path: "tests/test_vis.py", content: "assert True\n", readOnly: true }]),
    hiddenTestsJson: JSON.stringify([{ path: "tests/test_hid.py", content: "assert True\n", readOnly: true }]),
    hiddenPhasesJson: "[]",
    rubricJson: JSON.stringify([
      {
        key: "correctness",
        name: "Correctness",
        description: "Passes tests",
        weight: 100,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
    ]),
    defaultCodingModelId: "model-configured-42",
    defaultSystemPrompt: "You are a helpful coding interview assistant.",
    defaultMaxAiTurns: 20,
    defaultMaxAiTokens: 45000,
    createdAt: now,
    updatedAt: now,
    _count: { sessions: 0 },
    ...overrides,
  };
}

describe("apps/web — Admin problem export/import round-trip & validation", () => {
  beforeEach(() => {
    dbState.row = makeValidProblemRow();
    problemUpdateMock.mockClear();
  });

  it("exports portable JSON without defaultCodingModelId and re-imports as UNCHANGED preserving configured model", async () => {
    const exportRes = await exportProblemGET(
      new Request("http://localhost/api/admin/problems/prob-1/export"),
      { params: Promise.resolve({ id: "prob-1" }) }
    );
    expect(exportRes.status).toBe(200);
    const exportedPkg = (await exportRes.json()) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(exportedPkg, "defaultCodingModelId")).toBe(false);

    // Dry-run re-import of the exact exported JSON reports UNCHANGED
    const dryRes = await importProblemPOST(
      new Request("http://localhost/api/admin/problems/import?dryRun=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(exportedPkg),
      })
    );
    expect(dryRes.status).toBe(200);
    const dryData = (await dryRes.json()) as { action: string; summary: { nextVersion: number } };
    expect(dryData.action).toBe("UNCHANGED");
    expect(dryData.summary.nextVersion).toBe(2);

    // Committed re-import writes 0 updates and preserves defaultCodingModelId
    const commitRes = await importProblemPOST(
      new Request("http://localhost/api/admin/problems/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(exportedPkg),
      })
    );
    expect(commitRes.status).toBe(200);
    const commitData = (await commitRes.json()) as { action: string };
    expect(commitData.action).toBe("UNCHANGED");
    expect(problemUpdateMock).not.toHaveBeenCalled();
    expect(dbState.row!.defaultCodingModelId).toBe("model-configured-42");
  });

  it("returns 422 when exporting persisted problems with malformed JSON or invalid legacy array anchors", async () => {
    dbState.row = makeValidProblemRow({
      rubricJson: JSON.stringify([
        {
          key: "correctness",
          name: "Correctness",
          description: "Passes tests",
          weight: 100,
          anchors: [null, "Low", "Fair", "Good", "Great"],
        },
      ]),
    });
    const invalidSchemaRes = await exportProblemGET(
      new Request("http://localhost/api/admin/problems/prob-1/export"),
      { params: Promise.resolve({ id: "prob-1" }) }
    );
    expect(invalidSchemaRes.status).toBe(422);

    dbState.row = makeValidProblemRow({ starterFilesJson: "{not valid json" });
    const invalidJsonRes = await exportProblemGET(
      new Request("http://localhost/api/admin/problems/prob-1/export"),
      { params: Promise.resolve({ id: "prob-1" }) }
    );
    expect(invalidJsonRes.status).toBe(422);

    dbState.row = makeValidProblemRow({ hiddenPhasesJson: "" });
    const emptyPhasesJsonRes = await exportProblemGET(
      new Request("http://localhost/api/admin/problems/prob-1/export"),
      { params: Promise.resolve({ id: "prob-1" }) }
    );
    expect(emptyPhasesJsonRes.status).toBe(422);

    // Corrective import of a valid package heals the corrupted empty hiddenPhasesJson row (UPDATE, never UNCHANGED!)
    const validPkg = {
      slug: "portable-roundtrip-task",
      title: "Portable Roundtrip Task",
      descriptionMd: "# Portable Roundtrip Task\nImplement solve() cleanly.",
      assistantContext: "",
      language: "python",
      difficulty: "MEDIUM",
      defaultDurationMin: 45,
      starterFiles: [{ path: "app.py", content: "def solve(): return 1\n", readOnly: false }],
      visibleTests: [{ path: "tests/test_vis.py", content: "assert True\n", readOnly: true }],
      hiddenTests: [{ path: "tests/test_hid.py", content: "assert True\n", readOnly: true }],
      hiddenPhases: [],
      rubric: [
        {
          key: "correctness",
          name: "Correctness",
          description: "Passes tests",
          weight: 100,
          anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
        },
      ],
      defaultSystemPrompt: "You are a helpful coding interview assistant.",
      defaultMaxAiTurns: 20,
      defaultMaxAiTokens: 45000,
    };
    const repairDry = await importProblemPOST(
      new Request("http://localhost/api/admin/problems/import?dryRun=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validPkg),
      })
    );
    expect(repairDry.status).toBe(200);
    expect(((await repairDry.json()) as { action: string }).action).toBe("UPDATE");

    const repairCommit = await importProblemPOST(
      new Request("http://localhost/api/admin/problems/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validPkg),
      })
    );
    expect(repairCommit.status).toBe(200);
    expect(((await repairCommit.json()) as { action: string }).action).toBe("UPDATE");
    expect(problemUpdateMock).toHaveBeenCalledTimes(1);

    // Misplaced Git-manifest top-level `hiddenTestPhases` in JSON import MUST be rejected with 400
    const badPhaseImport = await importProblemPOST(
      new Request("http://localhost/api/admin/problems/import?dryRun=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...validPkg,
          hiddenTestPhases: { "tests/test_hid.py": "phase-2" },
        }),
      })
    );
    expect(badPhaseImport.status).toBe(400);
    expect(((await badPhaseImport.json()) as { error: string }).error).toContain("hiddenTests[]");
  });
});
