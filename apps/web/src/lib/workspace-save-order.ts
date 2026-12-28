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
  quotaBlocked?: boolean;
}

/**
 * Returns true if saving `path` as a `MANUAL` edit should be deferred because another file
 * still has an unpersisted, non-quota-blocked AI Apply from an earlier mutation (`opSeq < targetOpSeq`).
 *
 * Guarantees:
 * - Zero circular deferral: a file with its own eligible pending Apply is never deferred,
 *   and `opSeq` defines a strict total order.
 * - Zero reversed chronology: a later AI Apply (`opSeq >= targetOpSeq`) never delays an
 *   earlier queued manual edit.
 * - Quota (HTTP 413) recovery: an Apply blocked by workspace quota never prevents a manual
 *   edit on another file from persisting to free space.
 */
export function shouldDeferManualFileSave(
  path: string,
  targetRev: number,
  targetOpSeq: number,
  source: FileSaveSource,
  pendingAppliesByPath: ReadonlyMap<string, ReadonlyArray<PendingApplyAttribution>>
): boolean {
  if (source !== "MANUAL") return false;
  const ownHasEligibleApply = (pendingAppliesByPath.get(path) ?? []).some(
    (a) => a.rev <= targetRev
  );
  if (ownHasEligibleApply) return false;

  for (const [otherPath, queue] of pendingAppliesByPath.entries()) {
    if (otherPath === path) continue;
    for (const apply of queue) {
      if (!apply.quotaBlocked && apply.opSeq < targetOpSeq) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns other dirty files that have earlier (`opSeq < targetOpSeq`), non-quota-blocked
 * pending AI Apply attributions, ordered ascending by earliest pending `opSeq`.
 */
export function getPrecedingPendingApplyPaths(
  targetPath: string,
  targetOpSeq: number,
  dirtyByPath: ReadonlyMap<string, DirtyFileEntry>,
  pendingAppliesByPath: ReadonlyMap<string, ReadonlyArray<PendingApplyAttribution>>
): string[] {
  const candidates: Array<{ path: string; earliestOpSeq: number }> = [];
  for (const [otherPath, queue] of pendingAppliesByPath.entries()) {
    if (otherPath === targetPath || !dirtyByPath.has(otherPath)) continue;
    let earliest = Number.POSITIVE_INFINITY;
    for (const apply of queue) {
      if (!apply.quotaBlocked && apply.opSeq < targetOpSeq && apply.opSeq < earliest) {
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
 * 1. Non-quota-blocked files first, strictly ascending by earliest mutation `opSeq`
 *    (considering both the dirty edit and any pending Apply on that file), preserving
 *    exact cross-file chronology across both manual edits and AI Applies.
 * 2. Quota-blocked (HTTP 413) files last so manual shrinking edits on other files persist
 *    first and free workspace quota before quota-blocked Applies retry.
 */
export function sortDirtyFilesForFlush(
  dirtyByPath: ReadonlyMap<string, DirtyFileEntry>,
  pendingAppliesByPath: ReadonlyMap<string, ReadonlyArray<PendingApplyAttribution>>
): Array<[string, DirtyFileEntry]> {
  const rank = (
    path: string,
    entry: DirtyFileEntry
  ): { quotaBucket: number; effectiveOpSeq: number } => {
    const queue = pendingAppliesByPath.get(path) ?? [];
    const quotaBlocked = queue.some((a) => a.quotaBlocked);
    let earliestOpSeq = entry.opSeq;
    for (const apply of queue) {
      if (apply.opSeq < earliestOpSeq) earliestOpSeq = apply.opSeq;
    }
    return { quotaBucket: quotaBlocked ? 1 : 0, effectiveOpSeq: earliestOpSeq };
  };

  return Array.from(dirtyByPath.entries()).sort(([pA, eA], [pB, eB]) => {
    const rA = rank(pA, eA);
    const rB = rank(pB, eB);
    if (rA.quotaBucket !== rB.quotaBucket) return rA.quotaBucket - rB.quotaBucket;
    return rA.effectiveOpSeq - rB.effectiveOpSeq;
  });
}

/**
 * Returns previously deferred manual file paths that are no longer blocked by any earlier
 * non-quota-blocked pending Apply, ordered ascending by `opSeq`.
 */
export function getUnblockedDeferredPaths(
  deferredPaths: ReadonlySet<string>,
  dirtyByPath: ReadonlyMap<string, DirtyFileEntry>,
  pendingAppliesByPath: ReadonlyMap<string, ReadonlyArray<PendingApplyAttribution>>
): string[] {
  const ready: Array<{ path: string; opSeq: number }> = [];
  for (const path of deferredPaths) {
    const entry = dirtyByPath.get(path);
    if (!entry) continue;
    if (
      !shouldDeferManualFileSave(
        path,
        entry.rev,
        entry.opSeq,
        entry.source,
        pendingAppliesByPath
      )
    ) {
      ready.push({ path, opSeq: entry.opSeq });
    }
  }
  ready.sort((a, b) => a.opSeq - b.opSeq);
  return ready.map((r) => r.path);
}
