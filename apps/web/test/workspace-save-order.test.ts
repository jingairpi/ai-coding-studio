import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkspaceSaveController,
  type WorkspaceSavePutPayload,
} from "../src/lib/workspace-save-order";

describe("apps/web — production WorkspaceSaveController ordering & Apply deferral", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("defers manual edit on B while earlier Apply on A is failing, then auto-flushes B after A recovers", async () => {
    vi.useFakeTimers();
    const puts: WorkspaceSavePutPayload[] = [];
    let aFailures = 0;
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        if (payload.path === "A" && aFailures < 2) {
          aFailures += 1;
          return { ok: false, status: 503 };
        }
        return { ok: true, status: 200 };
      },
    });
    ctrl.syncSavedFiles([
      { path: "A", content: "init-a" },
      { path: "B", content: "init-b" },
    ]);

    expect(
      await ctrl.applyAiSnippet("A", "ai-a", {
        clientApplyId: "app-a",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);

    ctrl.scheduleManualSave("B", "manual-b");
    await vi.advanceTimersByTimeAsync(500);
    await ctrl.waitForIdle();
    // Debounce retried A (attempt 2, failed) and deferred B without issuing a PUT for B
    expect(puts.map((p) => p.path)).toEqual(["A", "A"]);
    expect(ctrl.hasDirtyFiles()).toBe(true);

    // Flush recovers A first and persists B immediately after
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(puts.map((p) => `${p.path}:${p.source}:${p.applyAttributions?.length ?? 0}`)).toEqual([
      "A:AI_APPLY:1",
      "A:AI_APPLY:1",
      "A:AI_APPLY:1",
      "B:MANUAL:0",
    ]);
    ctrl.dispose();
  });

  it("never deadlocks when two files each have a failed Apply followed by a manual edit", async () => {
    vi.useFakeTimers();
    const puts: WorkspaceSavePutPayload[] = [];
    let online = false;
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        return { ok: online, status: online ? 200 : 503 };
      },
    });
    ctrl.syncSavedFiles([
      { path: "A", content: "init-a" },
      { path: "B", content: "init-b" },
    ]);

    expect(
      await ctrl.applyAiSnippet("A", "ai-a", {
        clientApplyId: "app-a",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl.scheduleManualSave("A", "ai-a-edited");
    expect(
      await ctrl.applyAiSnippet("B", "ai-b", {
        clientApplyId: "app-b",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl.scheduleManualSave("B", "ai-b-edited");

    online = true;
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(
      puts.slice(-2).map((p) => `${p.path}:${p.source}:${p.applyAttributions?.[0]?.clientApplyId}`)
    ).toEqual(["A:MANUAL:app-a", "B:MANUAL:app-b"]);
    ctrl.dispose();
  });

  it("preserves A -> B chronology when A debounce fires after failed Apply A -> Apply B -> manual A -> manual B", async () => {
    vi.useFakeTimers();
    const puts: WorkspaceSavePutPayload[] = [];
    let online = false;
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        return { ok: online, status: online ? 200 : 503 };
      },
    });
    ctrl.syncSavedFiles([
      { path: "A", content: "init-a" },
      { path: "B", content: "init-b" },
    ]);

    expect(
      await ctrl.applyAiSnippet("A", "ai-a", {
        clientApplyId: "app-a",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    expect(
      await ctrl.applyAiSnippet("B", "ai-b", {
        clientApplyId: "app-b",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);

    // Edit A at t=0, edit B at t=100ms, reconnect at t=200ms -> A's timer fires FIRST at t=500ms
    ctrl.scheduleManualSave("A", "manual-a");
    await vi.advanceTimersByTimeAsync(100);
    ctrl.scheduleManualSave("B", "manual-b");
    online = true;

    await vi.advanceTimersByTimeAsync(400);
    await ctrl.waitForIdle();
    await vi.advanceTimersByTimeAsync(100);
    await ctrl.waitForIdle();

    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(
      puts.slice(-2).map((p) => `${p.path}:${p.source}:${p.applyAttributions?.[0]?.clientApplyId}`)
    ).toEqual(["A:MANUAL:app-a", "B:MANUAL:app-b"]);
    ctrl.dispose();
  });

  it("preserves chronology when a slow save on C lets a later Apply on B queue behind an earlier manual edit on A", async () => {
    vi.useFakeTimers();
    const puts: WorkspaceSavePutPayload[] = [];
    let releaseC!: () => void;
    const cBlocked = new Promise<void>((resolve) => {
      releaseC = resolve;
    });
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        if (payload.path === "C") await cBlocked;
        return { ok: true, status: 200 };
      },
    });

    ctrl.scheduleManualSave("C", "c1");
    await vi.advanceTimersByTimeAsync(500);
    ctrl.scheduleManualSave("A", "a-before-apply");
    await vi.advanceTimersByTimeAsync(500);
    const bPromise = ctrl.applyAiSnippet("B", "ai-b", {
      clientApplyId: "app-b",
      messageId: "m1",
      linesInserted: 1,
    });

    releaseC();
    expect(await bPromise).toBe(true);
    await ctrl.waitForIdle();
    expect(puts.map((p) => `${p.path}:${p.source}`)).toEqual([
      "C:MANUAL",
      "A:MANUAL",
      "B:AI_APPLY",
    ]);
    ctrl.dispose();
  });

  it("enforces strict HTTP 413 quota recovery: shrinking B bypasses 413 A, same-size B defers, and shrinking A clears stale 413 flag", async () => {
    vi.useFakeTimers();
    const serverFiles = new Map<string, string>([
      ["A", "a".repeat(20)],
      ["B", "b".repeat(80)],
    ]);
    const MAX_BYTES = 120;
    const puts: WorkspaceSavePutPayload[] = [];
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        const next = new Map(serverFiles);
        next.set(payload.path, payload.content);
        let total = 0;
        for (const v of next.values()) total += v.length;
        if (total > MAX_BYTES) return { ok: false, status: 413 };
        serverFiles.set(payload.path, payload.content);
        return { ok: true, status: 200 };
      },
    });
    ctrl.syncSavedFiles([
      { path: "A", content: serverFiles.get("A")! },
      { path: "B", content: serverFiles.get("B")! },
    ]);

    // 1. Apply A grows to 60 bytes (60 + 80 = 140 > 120) -> 413
    expect(
      await ctrl.applyAiSnippet("A", "a".repeat(60), {
        clientApplyId: "app-a",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);

    // 2. Same-size edit on B (80 bytes -> NOT shrinking) MUST NOT overtake 413-rejected A
    ctrl.scheduleManualSave("B", "x".repeat(80));
    await vi.advanceTimersByTimeAsync(500);
    await ctrl.waitForIdle();
    expect(puts.filter((p) => p.path === "B")).toHaveLength(0);

    // 3. Shrinking edit on B (10 bytes < 80 bytes) bypasses 413 A and frees space for A on flush
    ctrl.scheduleManualSave("B", "b".repeat(10));
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(puts.slice(-2).map((p) => `${p.path}:${p.content.length}`)).toEqual(["B:10", "A:60"]);

    // 4. Stale quota flag check with competing shrink: Apply A returns 413 (115 + 10 = 125 > 120),
    //    then candidate shrinks A to 30 bytes (clearing stale 413 on rev 2) AND shrinks B to 5 bytes.
    //    Because A's 413 flag is revision-scoped and cleared, anyQuotaRejected is false and exact
    //    chronology A -> B is preserved (a stale 413 flag would wrongly hoist shrinking B ahead of A!).
    expect(
      await ctrl.applyAiSnippet("A", "a".repeat(115), {
        clientApplyId: "app-a2",
        messageId: "m2",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl.scheduleManualSave("A", "a".repeat(30));
    ctrl.scheduleManualSave("B", "b".repeat(5));
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(puts.slice(-2).map((p) => `${p.path}:${p.content.length}`)).toEqual(["A:30", "B:5"]);
    ctrl.dispose();
  });

  it("unblocks deferred manual edit B when earlier Apply A commits without sending duplicate PUTs for superseded edits", async () => {
    vi.useFakeTimers();
    const puts: WorkspaceSavePutPayload[] = [];
    let aOnline = false;
    let cOnline = false;
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        if (payload.path === "A") return { ok: aOnline, status: aOnline ? 200 : 503 };
        if (payload.path === "C") return { ok: cOnline, status: cOnline ? 200 : 503 };
        return { ok: true, status: 200 };
      },
    });
    ctrl.syncSavedFiles([
      { path: "A", content: "init-a" },
      { path: "B", content: "init-b" },
      { path: "C", content: "init-c" },
    ]);

    // A (opSeq=1) fails -> B (opSeq=2) defers -> C (opSeq=3) fails
    expect(
      await ctrl.applyAiSnippet("A", "ai-a", {
        clientApplyId: "app-a",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl.scheduleManualSave("B", "manual-b");
    await vi.advanceTimersByTimeAsync(500);
    await ctrl.waitForIdle();
    expect(
      await ctrl.applyAiSnippet("C", "ai-c", {
        clientApplyId: "app-c",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);

    // Recover A only: A saves -> B auto-unblocks and saves once even while later C stays dirty
    aOnline = true;
    ctrl.scheduleManualSave("A", "ai-a-2");
    await vi.advanceTimersByTimeAsync(500);
    await ctrl.waitForIdle();
    expect(puts.filter((p) => p.path === "B")).toHaveLength(1);
    expect(ctrl.hasDirtyFiles()).toBe(true); // C still dirty

    // Recover C: flush saves C once and clears dirty state
    cOnline = true;
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(puts.filter((p) => p.path === "B")).toHaveLength(1);
    ctrl.dispose();
  });

  it("returns true from flushAllDirtyFiles even if the candidate types a newer edit while the flush is in flight", async () => {
    vi.useFakeTimers();
    let releaseFirstPut!: () => void;
    const firstPutGate = new Promise<void>((resolve) => {
      releaseFirstPut = resolve;
    });
    const puts: WorkspaceSavePutPayload[] = [];
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        if (puts.length === 1) await firstPutGate;
        return { ok: true, status: 200 };
      },
    });
    ctrl.syncSavedFiles([{ path: "A", content: "v0" }]);

    ctrl.scheduleManualSave("A", "v1");
    const flushPromise = ctrl.flushAllDirtyFiles();
    // Candidate keeps typing mid-flush (e.g., after clicking Run Tests or Chat Send)
    ctrl.scheduleManualSave("A", "v2");
    releaseFirstPut();

    expect(await flushPromise).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(true);
    // Subsequent flush (e.g., submit drain loop) persists v2 cleanly
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(puts.map((p) => p.content)).toEqual(["v1", "v2"]);
    ctrl.dispose();
  });

  it("preserves locally confirmed PUT byte baselines against stale GET reconciliation", async () => {
    vi.useFakeTimers();
    const serverFiles = new Map<string, string>([
      ["A", "a".repeat(20)],
      ["B", "b".repeat(80)],
    ]);
    const MAX_BYTES = 120;
    const puts: WorkspaceSavePutPayload[] = [];
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        const next = new Map(serverFiles);
        next.set(payload.path, payload.content);
        let total = 0;
        for (const v of next.values()) total += v.length;
        if (total > MAX_BYTES) return { ok: false, status: 413 };
        serverFiles.set(payload.path, payload.content);
        return { ok: true, status: 200 };
      },
    });
    ctrl.syncSavedFiles([
      { path: "A", content: serverFiles.get("A")! },
      { path: "B", content: serverFiles.get("B")! },
    ]);

    // Shrink B from 80 -> 10 bytes and confirm PUT
    ctrl.scheduleManualSave("B", "b".repeat(10));
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    // Stale GET arrives with pre-shrink 80-byte B; MUST NOT overwrite confirmed 10-byte baseline
    ctrl.syncSavedFiles([
      { path: "A", content: "a".repeat(20) },
      { path: "B", content: "b".repeat(80) },
    ]);

    // Apply A fails with 413 (115 + 10 = 125 > 120)
    expect(
      await ctrl.applyAiSnippet("A", "a".repeat(115), {
        clientApplyId: "app-a",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);

    // Same-size 10-byte edit on B is NOT shrinking relative to confirmed 10-byte baseline -> MUST defer!
    const putsBefore = puts.length;
    ctrl.scheduleManualSave("B", "x".repeat(10));
    await vi.advanceTimersByTimeAsync(500);
    await ctrl.waitForIdle();
    expect(puts.slice(putsBefore).filter((p) => p.path === "B")).toHaveLength(0);
    ctrl.dispose();
  });

  it("recovers three-file mixed failure (503 Apply A -> 413 Apply C -> shrink B) on the first flush in A -> B -> C order", async () => {
    const serverFiles = new Map<string, string>([
      ["A", "a".repeat(10)],
      ["B", "b".repeat(80)],
      ["C", "c".repeat(10)],
    ]);
    const MAX_BYTES = 120;
    let aOffline = true;
    const puts: WorkspaceSavePutPayload[] = [];
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        if (payload.path === "A" && aOffline) {
          return { ok: false, status: 503 };
        }
        const next = new Map(serverFiles);
        next.set(payload.path, payload.content);
        let total = 0;
        for (const v of next.values()) total += v.length;
        if (total > MAX_BYTES) return { ok: false, status: 413 };
        serverFiles.set(payload.path, payload.content);
        return { ok: true, status: 200 };
      },
    });
    ctrl.syncSavedFiles([
      { path: "A", content: serverFiles.get("A")! },
      { path: "B", content: serverFiles.get("B")! },
      { path: "C", content: serverFiles.get("C")! },
    ]);

    // Apply A20 -> 503, Apply C60 -> 413 (10 + 80 + 60 = 150 > 120), then shrink B10
    expect(
      await ctrl.applyAiSnippet("A", "a".repeat(20), {
        clientApplyId: "app-a",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    expect(
      await ctrl.applyAiSnippet("C", "c".repeat(60), {
        clientApplyId: "app-c",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl.scheduleManualSave("B", "b".repeat(10));

    // Reconnect A and flush once: Stratum 0 runs A (clears non-quota Apply), Stratum 1 runs B (frees quota), Stratum 2 runs C!
    aOffline = false;
    const putsBefore = puts.length;
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(puts.slice(putsBefore).map((p) => p.path)).toEqual(["A", "B", "C"]);
    ctrl.dispose();
  });

  it("suppresses duplicate PUTs via lastSavedRev when overlapping flushes queue the same revision", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let failSubsequent = false;
    const puts: WorkspaceSavePutPayload[] = [];
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        if (puts.length === 1) {
          await gate;
          failSubsequent = true;
          return { ok: true, status: 200 };
        }
        return { ok: !failSubsequent, status: failSubsequent ? 503 : 200 };
      },
    });
    ctrl.syncSavedFiles([{ path: "A", content: "v0" }]);

    ctrl.scheduleManualSave("A", "v1");
    // Two overlapping flushes both see A rev=1 dirty before the first PUT completes
    const flush1 = ctrl.flushAllDirtyFiles();
    const flush2 = ctrl.flushAllDirtyFiles();
    releaseFirst();

    expect(await Promise.all([flush1, flush2])).toEqual([true, true]);
    expect(puts).toHaveLength(1);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    ctrl.dispose();
  });

  it("runs shrinks before both earlier non-shrinking manual edits and later post-shrink Applies under 413 recovery", async () => {
    const serverFiles = new Map<string, string>([
      ["A", "a".repeat(10)],
      ["B", "b".repeat(80)],
      ["C", "c".repeat(10)],
    ]);
    const MAX_BYTES = 120;
    let aOffline = false;
    const puts: WorkspaceSavePutPayload[] = [];
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        if (payload.path === "A" && aOffline) return { ok: false, status: 503 };
        const next = new Map(serverFiles);
        next.set(payload.path, payload.content);
        let total = 0;
        for (const v of next.values()) total += v.length;
        if (total > MAX_BYTES) return { ok: false, status: 413 };
        serverFiles.set(payload.path, payload.content);
        return { ok: true, status: 200 };
      },
    });
    ctrl.syncSavedFiles([
      { path: "A", content: serverFiles.get("A")! },
      { path: "B", content: serverFiles.get("B")! },
      { path: "C", content: serverFiles.get("C")! },
    ]);

    // Case 1: manual growth A40 -> Apply C60 (413) -> shrink B10 => flush runs B -> A -> C and succeeds!
    ctrl.scheduleManualSave("A", "a".repeat(40));
    expect(
      await ctrl.applyAiSnippet("C", "c".repeat(60), {
        clientApplyId: "app-c1",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl.scheduleManualSave("B", "b".repeat(10));
    const putsBefore1 = puts.length;
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(puts.slice(putsBefore1).map((p) => p.path)).toEqual(["B", "A", "C"]);

    // Reset workspace to A10, B80, C10
    serverFiles.set("A", "a".repeat(10));
    serverFiles.set("B", "b".repeat(80));
    serverFiles.set("C", "c".repeat(10));
    const ctrl2 = createWorkspaceSaveController({
      putFile: async (payload) => {
        puts.push(payload);
        if (payload.path === "A" && aOffline) return { ok: false, status: 503 };
        const next = new Map(serverFiles);
        next.set(payload.path, payload.content);
        let total = 0;
        for (const v of next.values()) total += v.length;
        if (total > MAX_BYTES) return { ok: false, status: 413 };
        serverFiles.set(payload.path, payload.content);
        return { ok: true, status: 200 };
      },
    });
    ctrl2.syncSavedFiles([
      { path: "A", content: serverFiles.get("A")! },
      { path: "B", content: serverFiles.get("B")! },
      { path: "C", content: serverFiles.get("C")! },
    ]);

    // Case 2: Apply C60 (413) -> shrink B10 -> post-shrink Apply A45 (503) => reconnect & flush runs B -> C -> A!
    expect(
      await ctrl2.applyAiSnippet("C", "c".repeat(60), {
        clientApplyId: "app-c2",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl2.scheduleManualSave("B", "b".repeat(10));
    aOffline = true;
    expect(
      await ctrl2.applyAiSnippet("A", "a".repeat(45), {
        clientApplyId: "app-a2",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    aOffline = false;
    const putsBefore2 = puts.length;
    expect(await ctrl2.flushAllDirtyFiles()).toBe(true);
    expect(ctrl2.hasDirtyFiles()).toBe(false);
    expect(puts.slice(putsBefore2).map((p) => p.path)).toEqual(["B", "C", "A"]);
    ctrl.dispose();
    ctrl2.dispose();
  });

  it("refreshes byte baseline from fresher cross-tab GET updatedAt while still ignoring stale GETs", async () => {
    const serverFiles = new Map<string, string>([
      ["A", "a".repeat(20)],
      ["B", ""],
    ]);
    const MAX_BYTES = 120;
    let tick = Date.parse("2026-12-28T10:00:00.000Z");
    const nextIso = () => {
      tick += 1_000;
      return new Date(tick).toISOString();
    };
    const ctrl = createWorkspaceSaveController({
      putFile: async (payload) => {
        const next = new Map(serverFiles);
        next.set(payload.path, payload.content);
        let total = 0;
        for (const v of next.values()) total += v.length;
        if (total > MAX_BYTES) return { ok: false, status: 413 };
        serverFiles.set(payload.path, payload.content);
        return { ok: true, status: 200, updatedAt: nextIso() };
      },
    });
    const t0 = nextIso();
    ctrl.syncSavedFiles([{ path: "A", content: "a".repeat(20), updatedAt: t0 }]);
    // Local file creation confirms B at 0 bytes with t1
    const t1 = nextIso();
    ctrl.recordSavedContent("B", "", t1);

    // Another tab grows B to 80 bytes at fresher server timestamp t2 > t1
    const t2 = nextIso();
    serverFiles.set("B", "b".repeat(80));
    ctrl.syncSavedFiles([
      { path: "A", content: "a".repeat(20), updatedAt: t0 },
      { path: "B", content: "b".repeat(80), updatedAt: t2 },
    ]);

    // Stale GET with older t1 (0 bytes) must be ignored
    ctrl.syncSavedFiles([{ path: "B", content: "", updatedAt: t1 }]);

    // Apply A60 fails 413 (60 + 80 = 140 > 120); shrinking B to 10 (< 80) MUST now unblock A!
    expect(
      await ctrl.applyAiSnippet("A", "a".repeat(60), {
        clientApplyId: "app-a",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl.scheduleManualSave("B", "b".repeat(10));
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    ctrl.dispose();
  });

  it("returns true from an empty-dirty flush even if the candidate types while a file creation is in flight", async () => {
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const ctrl = createWorkspaceSaveController({
      putFile: async () => ({ ok: true, status: 200 }),
    });
    ctrl.syncSavedFiles([{ path: "A", content: "v0" }]);

    // Start New File on the serialized chain while nothing is dirty
    const createPromise = ctrl.enqueueSerialized(async () => {
      await createGate;
      ctrl.recordSavedContent("NEW", "", "2026-12-28T10:00:05.000Z");
      return true;
    });
    const flushPromise = ctrl.flushAllDirtyFiles();
    // Candidate types in A before creation completes
    ctrl.scheduleManualSave("A", "v1");
    releaseCreate();

    expect(await createPromise).toBe(true);
    expect(await flushPromise).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(true);
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    ctrl.dispose();
  });

  it("accepts fresher server updatedAt baselines even while a file is dirty and rejects delayed older create acknowledgements", async () => {
    const MAX_BYTES = 120;
    const t0 = "2026-12-28T10:00:00.000Z";
    const t1 = "2026-12-28T10:00:01.000Z";
    const t2 = "2026-12-28T10:00:02.000Z";
    const t3 = "2026-12-28T10:00:03.000Z";

    // Race 1: Create B0@t1 -> another tab grows B80@t2 -> Apply A60 gets 413 ->
    //         user types B10 (B is now dirty!) -> fresh GET B80@t2 arrives -> flush MUST succeed!
    const server1 = new Map<string, string>([
      ["A", "a".repeat(20)],
      ["B", "b".repeat(80)],
    ]);
    const ctrl1 = createWorkspaceSaveController({
      putFile: async (payload) => {
        const next = new Map(server1);
        next.set(payload.path, payload.content);
        let total = 0;
        for (const v of next.values()) total += v.length;
        if (total > MAX_BYTES) return { ok: false, status: 413 };
        server1.set(payload.path, payload.content);
        return { ok: true, status: 200, updatedAt: t3 };
      },
    });
    ctrl1.syncSavedFiles([{ path: "A", content: "a".repeat(20), updatedAt: t0 }]);
    ctrl1.recordSavedContent("B", "", t1);
    expect(
      await ctrl1.applyAiSnippet("A", "a".repeat(60), {
        clientApplyId: "app-a1",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl1.scheduleManualSave("B", "b".repeat(10));
    // Fresh GET arrives AFTER B became dirty locally
    ctrl1.syncSavedFiles([{ path: "B", content: "b".repeat(80), updatedAt: t2 }]);
    expect(await ctrl1.flushAllDirtyFiles()).toBe(true);
    expect(ctrl1.hasDirtyFiles()).toBe(false);
    ctrl1.dispose();

    // Race 2: Cross-tab GET B80@t2 arrives BEFORE delayed create acknowledgement B0@t1 ->
    //         stale B0@t1 MUST NOT clobber B80@t2 baseline, so shrinking B10 unblocks A60!
    const server2 = new Map<string, string>([
      ["A", "a".repeat(20)],
      ["B", "b".repeat(80)],
    ]);
    const ctrl2 = createWorkspaceSaveController({
      putFile: async (payload) => {
        const next = new Map(server2);
        next.set(payload.path, payload.content);
        let total = 0;
        for (const v of next.values()) total += v.length;
        if (total > MAX_BYTES) return { ok: false, status: 413 };
        server2.set(payload.path, payload.content);
        return { ok: true, status: 200, updatedAt: t3 };
      },
    });
    ctrl2.syncSavedFiles([
      { path: "A", content: "a".repeat(20), updatedAt: t0 },
      { path: "B", content: "b".repeat(80), updatedAt: t2 },
    ]);
    // Delayed older createFile ack arrives out of order
    ctrl2.recordSavedContent("B", "", t1);
    expect(
      await ctrl2.applyAiSnippet("A", "a".repeat(60), {
        clientApplyId: "app-a2",
        messageId: "m1",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl2.scheduleManualSave("B", "b".repeat(10));
    expect(await ctrl2.flushAllDirtyFiles()).toBe(true);
    expect(ctrl2.hasDirtyFiles()).toBe(false);
    ctrl2.dispose();
  });
});
