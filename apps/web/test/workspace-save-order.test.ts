import { describe, expect, it } from "vitest";
import {
  getPrecedingPendingApplyPaths,
  getUnblockedDeferredPaths,
  shouldDeferManualFileSave,
  sortDirtyFilesForFlush,
  type DirtyFileEntry,
  type FileSaveSource,
  type PendingApplyAttribution,
} from "../src/lib/workspace-save-order";

interface RecordedPut {
  path: string;
  source: FileSaveSource;
  applyIds: string[];
}

/**
 * Mirrors CandidateWorkspace's save state machine (saveChainRef, pendingApplyQueueRef,
 * dirtyContentsRef, deferredManualPathsRef) using the shared pure ordering helpers.
 */
function createWorkspaceSaveHarness(
  handler: (req: RecordedPut) => Promise<{ ok: boolean; status: number }>
) {
  const fileRevision = new Map<string, number>();
  let mutationSeq = 0;
  const dirty = new Map<string, DirtyFileEntry>();
  const pendingApplies = new Map<string, PendingApplyAttribution[]>();
  const deferredManualPaths = new Set<string>();
  let saveChain: Promise<boolean> = Promise.resolve(true);
  const puts: RecordedPut[] = [];

  function markDirty(path: string, content: string, source: FileSaveSource) {
    const rev = (fileRevision.get(path) ?? 0) + 1;
    const opSeq = ++mutationSeq;
    fileRevision.set(path, rev);
    dirty.set(path, { content, rev, opSeq, source });
    return { rev, opSeq };
  }

  function persistFile(
    path: string,
    content: string,
    expectedRev: number,
    source: FileSaveSource,
    expectedOpSeq: number
  ): Promise<boolean> {
    const flushUnblockedDeferred = (excludePath: string) => {
      if (deferredManualPaths.size === 0) return;
      const readyPaths = getUnblockedDeferredPaths(deferredManualPaths, dirty, pendingApplies);
      for (const deferredPath of readyPaths) {
        deferredManualPaths.delete(deferredPath);
        if (deferredPath === excludePath) continue;
        const entry = dirty.get(deferredPath);
        if (entry) {
          void persistFile(deferredPath, entry.content, entry.rev, entry.source, entry.opSeq);
        }
      }
    };

    const prev = saveChain;
    const next = prev.then(async () => {
      if (shouldDeferManualFileSave(path, expectedRev, expectedOpSeq, source, pendingApplies)) {
        deferredManualPaths.add(path);
        if ((fileRevision.get(path) ?? 0) === expectedRev) {
          dirty.set(path, { content, rev: expectedRev, opSeq: expectedOpSeq, source });
        }
        return false;
      }
      deferredManualPaths.delete(path);
      const eligible = (pendingApplies.get(path) ?? []).filter((a) => a.rev <= expectedRev);
      const batch = eligible.slice(-100);
      const req: RecordedPut = {
        path,
        source,
        applyIds: batch.map((a) => a.clientApplyId),
      };
      puts.push(req);
      const res = await handler(req);
      if (!res.ok) {
        const isQuotaReject = res.status === 413;
        for (const a of eligible) {
          a.quotaBlocked = isQuotaReject;
        }
        if ((fileRevision.get(path) ?? 0) === expectedRev) {
          dirty.set(path, { content, rev: expectedRev, opSeq: expectedOpSeq, source });
        }
        if (isQuotaReject) {
          flushUnblockedDeferred(path);
        }
        return false;
      }
      if (eligible.length > 0) {
        const consumed = new Set(eligible.map((a) => a.clientApplyId));
        const remaining = (pendingApplies.get(path) ?? []).filter(
          (a) => !consumed.has(a.clientApplyId)
        );
        if (remaining.length === 0) pendingApplies.delete(path);
        else pendingApplies.set(path, remaining);
      }
      if (dirty.get(path)?.rev === expectedRev) {
        dirty.delete(path);
      }
      if (eligible.length > 0) {
        flushUnblockedDeferred(path);
      }
      return true;
    });
    saveChain = next.catch(() => false);
    return next;
  }

  function applyCode(path: string, code: string, applyId: string) {
    const { rev, opSeq } = markDirty(path, code, "AI_APPLY");
    const queue = pendingApplies.get(path) ?? [];
    queue.push({ clientApplyId: applyId, messageId: "msg-1", linesInserted: 1, rev, opSeq });
    pendingApplies.set(path, queue);
    return persistFile(path, code, rev, "AI_APPLY", opSeq);
  }

  function manualEditAndDebounceFire(path: string, code: string) {
    const { rev, opSeq } = markDirty(path, code, "MANUAL");
    return {
      rev,
      opSeq,
      fireDebounce: () => {
        deferredManualPaths.delete(path);
        const preceding = getPrecedingPendingApplyPaths(path, opSeq, dirty, pendingApplies);
        for (const otherPath of preceding) {
          const otherDirty = dirty.get(otherPath);
          if (otherDirty) {
            deferredManualPaths.delete(otherPath);
            void persistFile(
              otherPath,
              otherDirty.content,
              otherDirty.rev,
              otherDirty.source,
              otherDirty.opSeq
            );
          }
        }
        return persistFile(path, code, rev, "MANUAL", opSeq);
      },
    };
  }

  async function flushAllDirtyFiles(): Promise<boolean> {
    const entries = sortDirtyFilesForFlush(dirty, pendingApplies);
    for (const [p] of entries) deferredManualPaths.delete(p);
    const promises = entries.map(([p, e]) => persistFile(p, e.content, e.rev, e.source, e.opSeq));
    if (promises.length === 0) {
      await saveChain;
      return dirty.size === 0;
    }
    const results = await Promise.all(promises);
    return results.every(Boolean);
  }

  async function drainChain() {
    await saveChain;
  }

  return {
    applyCode,
    manualEditAndDebounceFire,
    flushAllDirtyFiles,
    drainChain,
    puts,
    dirty,
    pendingApplies,
  };
}

describe("apps/web — workspace cross-file save ordering & Apply deferral", () => {
  it("defers manual edit on B while earlier Apply on A is failing, then auto-flushes B after A recovers", async () => {
    let failCount = 0;
    const h = createWorkspaceSaveHarness(async (req) => {
      if (req.path === "A" && failCount < 2) {
        failCount += 1;
        return { ok: false, status: 503 };
      }
      return { ok: true, status: 200 };
    });

    // 1. Apply on A fails (attempt 1)
    expect(await h.applyCode("A", "ai-a", "app-a")).toBe(false);
    // 2. Manual edit on B fires debounce: retries A (attempt 2, still fails) -> B defers without PUT
    const editB = h.manualEditAndDebounceFire("B", "manual-b");
    expect(await editB.fireDebounce()).toBe(false);
    expect(h.puts.map((p) => p.path)).toEqual(["A", "A"]);
    expect(h.dirty.has("B")).toBe(true);

    // 3. Network recovers; flushing A saves A (with attribution) first, then B immediately after
    expect(await h.flushAllDirtyFiles()).toBe(true);
    await h.drainChain();
    expect(h.dirty.size).toBe(0);
    expect(h.pendingApplies.size).toBe(0);
    expect(h.puts).toEqual([
      { path: "A", source: "AI_APPLY", applyIds: ["app-a"] },
      { path: "A", source: "AI_APPLY", applyIds: ["app-a"] },
      { path: "A", source: "AI_APPLY", applyIds: ["app-a"] },
      { path: "B", source: "MANUAL", applyIds: [] },
    ]);
  });

  it("never deadlocks when two files each have a failed Apply followed by a manual edit", async () => {
    let online = false;
    const h = createWorkspaceSaveHarness(async () => ({
      ok: online,
      status: online ? 200 : 503,
    }));

    // Offline sequence: Apply A -> manual edit A -> Apply B -> manual edit B
    expect(await h.applyCode("A", "ai-a", "app-a")).toBe(false);
    h.manualEditAndDebounceFire("A", "ai-a-edited");
    expect(await h.applyCode("B", "ai-b", "app-b")).toBe(false);
    h.manualEditAndDebounceFire("B", "ai-b-edited");

    // Reconnect: first flush MUST succeed for both A and B with zero circular deferral
    online = true;
    expect(await h.flushAllDirtyFiles()).toBe(true);
    await h.drainChain();
    expect(h.dirty.size).toBe(0);
    expect(h.pendingApplies.size).toBe(0);
    expect(h.puts.slice(-2)).toEqual([
      { path: "A", source: "MANUAL", applyIds: ["app-a"] },
      { path: "B", source: "MANUAL", applyIds: ["app-b"] },
    ]);
  });

  it("preserves chronology when a slow save on C lets a later Apply on B queue behind an earlier manual edit on A", async () => {
    let releaseC!: () => void;
    const cBlocked = new Promise<void>((resolve) => {
      releaseC = resolve;
    });
    const h = createWorkspaceSaveHarness(async (req) => {
      if (req.path === "C") await cBlocked;
      return { ok: true, status: 200 };
    });

    const editC = h.manualEditAndDebounceFire("C", "c1");
    const cPromise = editC.fireDebounce();
    const editA = h.manualEditAndDebounceFire("A", "a-before-apply");
    const aPromise = editA.fireDebounce();
    const bPromise = h.applyCode("B", "ai-b", "app-b");

    releaseC();
    expect(await Promise.all([cPromise, aPromise, bPromise])).toEqual([true, true, true]);
    expect(h.puts.map((p) => `${p.path}:${p.source}`)).toEqual([
      "C:MANUAL",
      "A:MANUAL",
      "B:AI_APPLY",
    ]);
  });

  it("allows manual shrinking edits on B to persist and unblock an HTTP 413 quota-rejected Apply on A", async () => {
    let bShrunk = false;
    const h = createWorkspaceSaveHarness(async (req) => {
      if (req.path === "A" && !bShrunk) {
        return { ok: false, status: 413 };
      }
      if (req.path === "B") {
        bShrunk = true;
        return { ok: true, status: 200 };
      }
      return { ok: true, status: 200 };
    });

    // Apply A fails with 413 workspace quota exceeded
    expect(await h.applyCode("A", "huge-ai-code", "app-a")).toBe(false);
    // Candidate shrinks B; flushAllDirtyFiles puts non-quota-blocked B first, freeing space for A
    h.manualEditAndDebounceFire("B", "tiny");
    expect(await h.flushAllDirtyFiles()).toBe(true);
    await h.drainChain();
    expect(h.dirty.size).toBe(0);
    expect(h.pendingApplies.size).toBe(0);
    expect(h.puts).toEqual([
      { path: "A", source: "AI_APPLY", applyIds: ["app-a"] },
      { path: "B", source: "MANUAL", applyIds: [] },
      { path: "A", source: "AI_APPLY", applyIds: ["app-a"] },
    ]);
  });

  it("unblocks deferred manual edit B as soon as earlier Apply A commits, even while later Apply C is still failing", async () => {
    let aOnline = false;
    const h = createWorkspaceSaveHarness(async (req) => {
      if (req.path === "A") return { ok: aOnline, status: aOnline ? 200 : 503 };
      if (req.path === "C") return { ok: false, status: 503 };
      return { ok: true, status: 200 };
    });

    // A (opSeq=1) fails -> B (opSeq=2) defers -> C (opSeq=3) fails
    expect(await h.applyCode("A", "ai-a", "app-a")).toBe(false);
    const editB = h.manualEditAndDebounceFire("B", "manual-b");
    expect(await editB.fireDebounce()).toBe(false);
    expect(await h.applyCode("C", "ai-c", "app-c")).toBe(false);

    // Recover A only (C remains failing): A commits -> B auto-unblocks and commits!
    aOnline = true;
    const editA2 = h.manualEditAndDebounceFire("A", "ai-a-2");
    expect(await editA2.fireDebounce()).toBe(true);
    await h.drainChain();
    expect(h.dirty.has("A")).toBe(false);
    expect(h.dirty.has("B")).toBe(false);
    expect(h.dirty.has("C")).toBe(true);
  });
});
