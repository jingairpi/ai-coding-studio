export type FileSaveSource = "MANUAL" | "AI_APPLY" | "AI_UNDO";

export interface DirtyFileEntry {
  content: string;
  rev: number;
  opSeq: number;
  source: FileSaveSource;
}

export interface PendingApplyAttribution {
  clientApplyId: string;
  messageId: string;
  linesInserted: number;
  rev: number;
  opSeq: number;
}

export interface WorkspaceSavePutPayload {
  path: string;
  content: string;
  createSnapshot: boolean;
  source: FileSaveSource;
  applyAttributions?: Array<{
    clientApplyId: string;
    messageId: string;
    linesInserted: number;
    mode: "REPLACE_FILE";
  }>;
}

export interface WorkspaceSaveControllerOptions {
  putFile: (
    payload: WorkspaceSavePutPayload
  ) => Promise<{ ok: boolean; status: number; updatedAt?: string }>;
  onSaveStateChange?: (state: "saved" | "saving" | "dirty") => void;
  onAppliesCommitted?: (deltaByMessageId: Map<string, number>) => void;
  debounceMs?: number;
  periodicSnapshotIntervalMs?: number;
  now?: () => number;
}

function parseUpdatedAtMs(updatedAt?: string): number | null {
  if (!updatedAt) return null;
  const ms = Date.parse(updatedAt);
  return Number.isFinite(ms) ? ms : null;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * Returns the earliest chronological mutation sequence owned by `path` (minimum of its
 * dirty edit `opSeq` and any unpersisted pending AI Apply `opSeq` on the same file).
 */
export function getEffectiveFileOpSeq(
  path: string,
  entryOpSeq: number,
  pendingAppliesByPath: ReadonlyMap<string, ReadonlyArray<PendingApplyAttribution>>
): number {
  let earliest = entryOpSeq;
  for (const apply of pendingAppliesByPath.get(path) ?? []) {
    if (apply.opSeq < earliest) earliest = apply.opSeq;
  }
  return earliest;
}

export function isFileCurrentlyQuotaRejected(
  path: string,
  dirtyByPath: ReadonlyMap<string, DirtyFileEntry>,
  quotaRejectedRevByPath: ReadonlyMap<string, number>
): boolean {
  const entry = dirtyByPath.get(path);
  return Boolean(entry && quotaRejectedRevByPath.get(path) === entry.rev);
}

/**
 * Returns true if saving `path` as a `MANUAL` edit should be deferred because another file
 * still has an unpersisted AI Apply from an earlier mutation (`opSeq < targetOpSeq`).
 *
 * Guarantees:
 * - Zero circular deferral: a file with its own eligible pending Apply is never deferred,
 *   and `opSeq` defines a strict total order.
 * - Zero reversed chronology: a later AI Apply (`opSeq >= targetOpSeq`) never delays an
 *   earlier queued manual edit.
 * - Scoped HTTP 413 quota recovery: ONLY a strictly shrinking edit (`targetIsShrinking`)
 *   is allowed to bypass a file whose current dirty revision was rejected with HTTP 413.
 */
export function shouldDeferManualFileSave(
  path: string,
  targetRev: number,
  targetOpSeq: number,
  source: FileSaveSource,
  targetIsShrinking: boolean,
  dirtyByPath: ReadonlyMap<string, DirtyFileEntry>,
  pendingAppliesByPath: ReadonlyMap<string, ReadonlyArray<PendingApplyAttribution>>,
  quotaRejectedRevByPath: ReadonlyMap<string, number>
): boolean {
  if (source !== "MANUAL") return false;
  const ownHasEligibleApply = (pendingAppliesByPath.get(path) ?? []).some(
    (a) => a.rev <= targetRev
  );
  if (ownHasEligibleApply) return false;

  for (const [otherPath, queue] of pendingAppliesByPath.entries()) {
    if (otherPath === path) continue;
    const otherQuotaRejected = isFileCurrentlyQuotaRejected(
      otherPath,
      dirtyByPath,
      quotaRejectedRevByPath
    );
    if (otherQuotaRejected && targetIsShrinking) continue;
    for (const apply of queue) {
      if (apply.opSeq < targetOpSeq) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns other dirty files that have earlier (`opSeq < targetEffectiveOpSeq`) pending AI
 * Apply attributions, ordered ascending by earliest pending `opSeq`. When `targetIsShrinking`
 * is true, skips files whose current revision was rejected with HTTP 413 so the shrinking edit
 * persists first to free quota.
 */
export function getPrecedingPendingApplyPaths(
  targetPath: string,
  targetEffectiveOpSeq: number,
  targetIsShrinking: boolean,
  dirtyByPath: ReadonlyMap<string, DirtyFileEntry>,
  pendingAppliesByPath: ReadonlyMap<string, ReadonlyArray<PendingApplyAttribution>>,
  quotaRejectedRevByPath: ReadonlyMap<string, number>
): string[] {
  const candidates: Array<{ path: string; earliestOpSeq: number }> = [];
  for (const [otherPath, queue] of pendingAppliesByPath.entries()) {
    if (otherPath === targetPath || !dirtyByPath.has(otherPath)) continue;
    const otherQuotaRejected = isFileCurrentlyQuotaRejected(
      otherPath,
      dirtyByPath,
      quotaRejectedRevByPath
    );
    if (otherQuotaRejected && targetIsShrinking) continue;
    let earliest = Number.POSITIVE_INFINITY;
    for (const apply of queue) {
      if (apply.opSeq < targetEffectiveOpSeq && apply.opSeq < earliest) {
        earliest = apply.opSeq;
      }
    }
    if (Number.isFinite(earliest)) {
      candidates.push({ path: otherPath, earliestOpSeq: earliest });
    }
  }
  candidates.sort((a, b) => a.earliestOpSeq - b.earliestOpSeq);
  return candidates.map((c) => c.path);
}

/**
 * Orders dirty files for `flushAllDirtyFiles()`:
 * - Normally sorts strictly ascending by `effectiveOpSeq` (exact cross-file chronology).
 * - If any dirty file's current revision was rejected with HTTP 413, uses two buckets:
 *   - Bucket 0: non-quota-rejected files that are strictly shrinking, OR carry their own
 *     pending Apply strictly earlier than the latest shrinking edit (`eff < latestShrinkOpSeq`).
 *   - Bucket 1: all remaining files (quota-rejected files, non-shrinking manual edits, and
 *     post-shrink Applies).
 *   Each bucket is sorted ascending by `effectiveOpSeq`.
 */
export function sortDirtyFilesForFlush(
  dirtyByPath: ReadonlyMap<string, DirtyFileEntry>,
  pendingAppliesByPath: ReadonlyMap<string, ReadonlyArray<PendingApplyAttribution>>,
  quotaRejectedRevByPath: ReadonlyMap<string, number>,
  lastSavedBytesByPath: ReadonlyMap<string, number>
): Array<[string, DirtyFileEntry]> {
  let anyQuotaRejected = false;
  let latestShrinkOpSeq = Number.NEGATIVE_INFINITY;
  for (const [path, entry] of dirtyByPath.entries()) {
    if (isFileCurrentlyQuotaRejected(path, dirtyByPath, quotaRejectedRevByPath)) {
      anyQuotaRejected = true;
      continue;
    }
    const savedBytes = lastSavedBytesByPath.get(path);
    if (savedBytes !== undefined && utf8ByteLength(entry.content) < savedBytes) {
      const eff = getEffectiveFileOpSeq(path, entry.opSeq, pendingAppliesByPath);
      if (eff > latestShrinkOpSeq) latestShrinkOpSeq = eff;
    }
  }

  const rank = (
    path: string,
    entry: DirtyFileEntry
  ): { bucket: number; effectiveOpSeq: number } => {
    const eff = getEffectiveFileOpSeq(path, entry.opSeq, pendingAppliesByPath);
    if (!anyQuotaRejected || !Number.isFinite(latestShrinkOpSeq)) {
      return { bucket: 0, effectiveOpSeq: eff };
    }
    if (isFileCurrentlyQuotaRejected(path, dirtyByPath, quotaRejectedRevByPath)) {
      return { bucket: 1, effectiveOpSeq: eff };
    }
    const savedBytes = lastSavedBytesByPath.get(path);
    const shrinking = savedBytes !== undefined && utf8ByteLength(entry.content) < savedBytes;
    const hasOwnPendingApply = (pendingAppliesByPath.get(path)?.length ?? 0) > 0;
    const inBucket0 = shrinking || (hasOwnPendingApply && eff < latestShrinkOpSeq);
    return { bucket: inBucket0 ? 0 : 1, effectiveOpSeq: eff };
  };

  return Array.from(dirtyByPath.entries()).sort(([pA, eA], [pB, eB]) => {
    const rA = rank(pA, eA);
    const rB = rank(pB, eB);
    if (rA.bucket !== rB.bucket) {
      return rA.bucket - rB.bucket;
    }
    return rA.effectiveOpSeq - rB.effectiveOpSeq;
  });
}

/**
 * Session-wide serialized workspace save controller shared by CandidateWorkspace and unit tests.
 */
export function createWorkspaceSaveController(options: WorkspaceSaveControllerOptions) {
  const debounceMs = options.debounceMs ?? 500;
  const periodicSnapshotIntervalMs = options.periodicSnapshotIntervalMs ?? 60_000;
  const nowFn = options.now ?? (() => Date.now());

  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const fileRevision = new Map<string, number>();
  const lastSavedRev = new Map<string, number>();
  const lastSavedBytes = new Map<string, number>();
  const lastSavedUpdatedAtMs = new Map<string, number>();
  const locallyConfirmedWithoutTs = new Set<string>();
  const quotaRejectedRev = new Map<string, number>();
  const dirtyContents = new Map<string, DirtyFileEntry>();
  const pendingApplyQueue = new Map<string, PendingApplyAttribution[]>();
  const deferredManualPaths = new Set<string>();
  let mutationSeq = 0;
  let saveChain: Promise<boolean> = Promise.resolve(true);
  let lastPeriodicSnapshotAt = nowFn();

  function isShrinking(path: string, content: string): boolean {
    const savedBytes = lastSavedBytes.get(path);
    if (savedBytes === undefined) return false;
    return utf8ByteLength(content) < savedBytes;
  }

  function updateSavedBaseline(
    path: string,
    content: string,
    updatedAt: string | undefined,
    isLocalConfirmation: boolean
  ): boolean {
    const incomingTs = parseUpdatedAtMs(updatedAt);
    const knownTs = lastSavedUpdatedAtMs.get(path);
    if (incomingTs !== null) {
      if (knownTs !== undefined) {
        if (incomingTs <= knownTs) return false;
      } else if (!isLocalConfirmation && locallyConfirmedWithoutTs.has(path)) {
        return false;
      }
      lastSavedBytes.set(path, utf8ByteLength(content));
      lastSavedUpdatedAtMs.set(path, incomingTs);
      locallyConfirmedWithoutTs.delete(path);
      return true;
    }

    if (isLocalConfirmation) {
      lastSavedBytes.set(path, utf8ByteLength(content));
      locallyConfirmedWithoutTs.add(path);
      return true;
    }
    if (!dirtyContents.has(path) && knownTs === undefined && !locallyConfirmedWithoutTs.has(path)) {
      lastSavedBytes.set(path, utf8ByteLength(content));
      return true;
    }
    return false;
  }

  function syncSavedFiles(
    files: ReadonlyArray<{ path: string; content: string; updatedAt?: string }>
  ) {
    let anyUpdated = false;
    for (const f of files) {
      if (updateSavedBaseline(f.path, f.content, f.updatedAt, false)) {
        anyUpdated = true;
      }
    }
    if (anyUpdated) {
      flushUnblockedDeferred("");
    }
  }

  function recordSavedContent(path: string, content: string, updatedAt?: string) {
    updateSavedBaseline(path, content, updatedAt, true);
  }

  function clearTimer(path: string) {
    const existing = saveTimers.get(path);
    if (existing) {
      clearTimeout(existing);
      saveTimers.delete(path);
    }
  }

  function markDirty(
    path: string,
    content: string,
    source: FileSaveSource = "MANUAL"
  ): { rev: number; opSeq: number } {
    const rev = (fileRevision.get(path) ?? 0) + 1;
    const opSeq = ++mutationSeq;
    fileRevision.set(path, rev);
    dirtyContents.set(path, { content, rev, opSeq, source });
    deferredManualPaths.delete(path);
    return { rev, opSeq };
  }

  function flushUnblockedDeferred(excludePath: string) {
    if (deferredManualPaths.size === 0) return;
    const ready: Array<{ path: string; opSeq: number }> = [];
    for (const deferredPath of deferredManualPaths) {
      const entry = dirtyContents.get(deferredPath);
      if (!entry) {
        deferredManualPaths.delete(deferredPath);
        continue;
      }
      if (
        !shouldDeferManualFileSave(
          deferredPath,
          entry.rev,
          entry.opSeq,
          entry.source,
          isShrinking(deferredPath, entry.content),
          dirtyContents,
          pendingApplyQueue,
          quotaRejectedRev
        )
      ) {
        ready.push({ path: deferredPath, opSeq: entry.opSeq });
      }
    }
    ready.sort((a, b) => a.opSeq - b.opSeq);
    for (const { path: deferredPath } of ready) {
      deferredManualPaths.delete(deferredPath);
      if (deferredPath === excludePath || saveTimers.has(deferredPath)) continue;
      const deferredEntry = dirtyContents.get(deferredPath);
      if (deferredEntry) {
        void persistFile(
          deferredPath,
          deferredEntry.content,
          false,
          deferredEntry.rev,
          deferredEntry.source,
          deferredEntry.opSeq
        );
      }
    }
  }

  function persistFile(
    path: string,
    content: string,
    createSnapshot = false,
    expectedRev?: number,
    source: FileSaveSource = "MANUAL",
    expectedOpSeq?: number
  ): Promise<boolean> {
    const targetRev = expectedRev ?? fileRevision.get(path) ?? 0;
    const targetOpSeq =
      expectedOpSeq ?? dirtyContents.get(path)?.opSeq ?? ++mutationSeq;

    const prevChain = saveChain;
    const nextChain = prevChain.then(async () => {
      // Skip duplicate or superseded queued saves whose revision is already persisted on server
      if (targetRev > 0 && targetRev <= (lastSavedRev.get(path) ?? 0)) {
        return true;
      }

      if (
        shouldDeferManualFileSave(
          path,
          targetRev,
          targetOpSeq,
          source,
          isShrinking(path, content),
          dirtyContents,
          pendingApplyQueue,
          quotaRejectedRev
        )
      ) {
        if ((fileRevision.get(path) ?? 0) === targetRev) {
          deferredManualPaths.add(path);
          dirtyContents.set(path, { content, rev: targetRev, opSeq: targetOpSeq, source });
        }
        options.onSaveStateChange?.("dirty");
        return false;
      }

      deferredManualPaths.delete(path);
      options.onSaveStateChange?.("saving");
      try {
        const eligible = (pendingApplyQueue.get(path) ?? []).filter((a) => a.rev <= targetRev);
        const batch = eligible.slice(-100);
        const res = await options.putFile({
          path,
          content,
          createSnapshot,
          source,
          ...(batch.length > 0
            ? {
                applyAttributions: batch.map((a) => ({
                  clientApplyId: a.clientApplyId,
                  messageId: a.messageId,
                  linesInserted: a.linesInserted,
                  mode: "REPLACE_FILE" as const,
                })),
              }
            : {}),
        });
        if (!res.ok) {
          if (res.status === 413) {
            quotaRejectedRev.set(path, targetRev);
          } else if (quotaRejectedRev.get(path) === targetRev) {
            quotaRejectedRev.delete(path);
          }
          if ((fileRevision.get(path) ?? 0) === targetRev) {
            dirtyContents.set(path, { content, rev: targetRev, opSeq: targetOpSeq, source });
          }
          if (res.status === 413) {
            flushUnblockedDeferred(path);
          }
          options.onSaveStateChange?.("dirty");
          return false;
        }

        lastSavedRev.set(path, Math.max(lastSavedRev.get(path) ?? 0, targetRev));
        recordSavedContent(path, content, res.updatedAt);
        if (quotaRejectedRev.get(path) === targetRev) {
          quotaRejectedRev.delete(path);
        }

        if (eligible.length > 0) {
          const consumedIds = new Set(eligible.map((a) => a.clientApplyId));
          const remaining = (pendingApplyQueue.get(path) ?? []).filter(
            (a) => !consumedIds.has(a.clientApplyId)
          );
          if (remaining.length === 0) pendingApplyQueue.delete(path);
          else pendingApplyQueue.set(path, remaining);

          const deltaByMsg = new Map<string, number>();
          for (const a of batch) {
            deltaByMsg.set(a.messageId, (deltaByMsg.get(a.messageId) ?? 0) + 1);
          }
          options.onAppliesCommitted?.(deltaByMsg);
        }

        if (dirtyContents.get(path)?.rev === targetRev) {
          dirtyContents.delete(path);
        }
        if (eligible.length > 0) {
          flushUnblockedDeferred(path);
        }
        options.onSaveStateChange?.(dirtyContents.size === 0 ? "saved" : "dirty");
        return true;
      } catch {
        if ((fileRevision.get(path) ?? 0) === targetRev) {
          dirtyContents.set(path, { content, rev: targetRev, opSeq: targetOpSeq, source });
        }
        options.onSaveStateChange?.("dirty");
        return false;
      }
    });
    saveChain = nextChain.catch(() => false);
    return nextChain;
  }

  function scheduleManualSave(path: string, content: string): void {
    const { rev, opSeq } = markDirty(path, content, "MANUAL");
    options.onSaveStateChange?.("dirty");
    clearTimer(path);
    saveTimers.set(
      path,
      setTimeout(() => {
        saveTimers.delete(path);
        deferredManualPaths.delete(path);
        const targetEffectiveOpSeq = getEffectiveFileOpSeq(path, opSeq, pendingApplyQueue);
        const targetShrinking = isShrinking(path, content);
        const precedingPaths = getPrecedingPendingApplyPaths(
          path,
          targetEffectiveOpSeq,
          targetShrinking,
          dirtyContents,
          pendingApplyQueue,
          quotaRejectedRev
        );
        for (const otherPath of precedingPaths) {
          const otherDirty = dirtyContents.get(otherPath);
          if (otherDirty) {
            clearTimer(otherPath);
            deferredManualPaths.delete(otherPath);
            void persistFile(
              otherPath,
              otherDirty.content,
              false,
              otherDirty.rev,
              otherDirty.source,
              otherDirty.opSeq
            );
          }
        }
        const now = nowFn();
        const shouldSnapshot = now - lastPeriodicSnapshotAt >= periodicSnapshotIntervalMs;
        if (shouldSnapshot) lastPeriodicSnapshotAt = now;
        void persistFile(path, content, shouldSnapshot, rev, "MANUAL", opSeq);
      }, debounceMs)
    );
  }

  function saveProgrammatic(
    path: string,
    content: string,
    source: "AI_APPLY" | "AI_UNDO"
  ): Promise<boolean> {
    clearTimer(path);
    const { rev, opSeq } = markDirty(path, content, source);
    options.onSaveStateChange?.("dirty");
    return persistFile(path, content, false, rev, source, opSeq);
  }

  function applyAiSnippet(
    path: string,
    code: string,
    meta: { clientApplyId: string; messageId: string; linesInserted: number }
  ): Promise<boolean> {
    clearTimer(path);
    const { rev, opSeq } = markDirty(path, code, "AI_APPLY");
    const queue = pendingApplyQueue.get(path) ?? [];
    queue.push({
      clientApplyId: meta.clientApplyId,
      messageId: meta.messageId,
      linesInserted: meta.linesInserted,
      rev,
      opSeq,
    });
    pendingApplyQueue.set(path, queue);
    options.onSaveStateChange?.("dirty");
    return persistFile(path, code, false, rev, "AI_APPLY", opSeq);
  }

  async function flushAllDirtyFiles(): Promise<boolean> {
    const startMutationSeq = mutationSeq;
    for (const timer of saveTimers.values()) {
      clearTimeout(timer);
    }
    saveTimers.clear();

    const entries = sortDirtyFilesForFlush(
      dirtyContents,
      pendingApplyQueue,
      quotaRejectedRev,
      lastSavedBytes
    );
    for (const [path] of entries) {
      deferredManualPaths.delete(path);
    }
    const pendingPromises: Array<Promise<boolean>> = [];
    for (const [path, entry] of entries) {
      pendingPromises.push(
        persistFile(path, entry.content, false, entry.rev, entry.source, entry.opSeq)
      );
    }

    if (pendingPromises.length === 0) {
      await saveChain;
      // Only fail if an edit that predated this flush failed and remained dirty;
      // edits typed while awaiting an unrelated task (e.g. file creation) must not fail it.
      for (const entry of dirtyContents.values()) {
        if (entry.opSeq <= startMutationSeq) return false;
      }
      return true;
    }
    const results = await Promise.all(pendingPromises);
    return results.every(Boolean);
  }

  function enqueueSerialized(task: () => Promise<boolean>): Promise<boolean> {
    const prevChain = saveChain;
    const nextChain = prevChain.then(task);
    saveChain = nextChain.catch(() => false);
    return nextChain;
  }

  function dispose() {
    for (const timer of saveTimers.values()) {
      clearTimeout(timer);
    }
    saveTimers.clear();
  }

  return {
    syncSavedFiles,
    recordSavedContent,
    scheduleManualSave,
    saveProgrammatic,
    applyAiSnippet,
    flushAllDirtyFiles,
    enqueueSerialized,
    dispose,
    hasDirtyFiles: () => dirtyContents.size > 0,
    getPendingApplyCount: (path: string) => pendingApplyQueue.get(path)?.length ?? 0,
    waitForIdle: () => saveChain,
  };
}

export type WorkspaceSaveController = ReturnType<typeof createWorkspaceSaveController>;
