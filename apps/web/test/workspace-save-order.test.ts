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

    // 4. Stale quota flag check: Apply A returns 413 (115 + 10 = 125 > 120), then candidate
    //    shrinks A to 30 bytes AND grows B to 80 bytes (30 + 80 = 110 <= 120).
    //    Editing A clears the stale 413 flag so A flushes BEFORE growing B and succeeds!
    expect(
      await ctrl.applyAiSnippet("A", "a".repeat(115), {
        clientApplyId: "app-a2",
        messageId: "m2",
        linesInserted: 1,
      })
    ).toBe(false);
    ctrl.scheduleManualSave("A", "a".repeat(30));
    ctrl.scheduleManualSave("B", "b".repeat(80));
    expect(await ctrl.flushAllDirtyFiles()).toBe(true);
    expect(ctrl.hasDirtyFiles()).toBe(false);
    expect(puts.slice(-2).map((p) => `${p.path}:${p.content.length}`)).toEqual(["A:30", "B:80"]);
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
});
