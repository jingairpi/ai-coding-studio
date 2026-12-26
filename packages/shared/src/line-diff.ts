export interface DiffHunk {
  id: string;
  beforeStartLine: number;
  beforeEndLine: number;
  afterStartLine: number;
  afterEndLine: number;
  removedLines: string[];
  addedLines: string[];
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

function detectEol(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

interface EditOp {
  type: "equal" | "delete" | "insert";
  beforeIdx: number;
  afterIdx: number;
  line: string;
}

/**
 * Computes line-level edit operations using prefix/suffix trimming followed by LCS DP
 * so large files with localized edits (e.g. prepending 1 line to a 5,000-line file)
 * compute exact minimal diffs without hitting the DP cell bound.
 */
function computeLineOps(beforeLines: string[], afterLines: string[]): EditOp[] {
  const totalM = beforeLines.length;
  const totalN = afterLines.length;

  // 1. Strip identical prefix lines
  let prefix = 0;
  const minLen = Math.min(totalM, totalN);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix++;
  }

  // 2. Strip identical suffix lines (without overlapping prefix)
  let suffix = 0;
  while (
    suffix < totalM - prefix &&
    suffix < totalN - prefix &&
    beforeLines[totalM - 1 - suffix] === afterLines[totalN - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: EditOp[] = [];
  for (let p = 0; p < prefix; p++) {
    ops.push({ type: "equal", beforeIdx: p, afterIdx: p, line: afterLines[p] });
  }

  const midM = totalM - prefix - suffix;
  const midN = totalN - prefix - suffix;

  if (midM > 0 || midN > 0) {
    if (midM === 0) {
      for (let j = 0; j < midN; j++) {
        ops.push({
          type: "insert",
          beforeIdx: prefix,
          afterIdx: prefix + j,
          line: afterLines[prefix + j],
        });
      }
    } else if (midN === 0) {
      for (let i = 0; i < midM; i++) {
        ops.push({
          type: "delete",
          beforeIdx: prefix + i,
          afterIdx: prefix,
          line: beforeLines[prefix + i],
        });
      }
    } else if (midM * midN > 2_000_000) {
      // Guard against extreme multi-thousand-line total rewrites
      for (let i = 0; i < midM; i++) {
        ops.push({
          type: "delete",
          beforeIdx: prefix + i,
          afterIdx: prefix,
          line: beforeLines[prefix + i],
        });
      }
      for (let j = 0; j < midN; j++) {
        ops.push({
          type: "insert",
          beforeIdx: prefix + midM,
          afterIdx: prefix + j,
          line: afterLines[prefix + j],
        });
      }
    } else {
      const dp: Int32Array[] = Array.from({ length: midM + 1 }, () => new Int32Array(midN + 1));
      for (let i = midM - 1; i >= 0; i--) {
        for (let j = midN - 1; j >= 0; j--) {
          if (beforeLines[prefix + i] === afterLines[prefix + j]) {
            dp[i][j] = dp[i + 1][j + 1] + 1;
          } else {
            dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < midM && j < midN) {
        if (beforeLines[prefix + i] === afterLines[prefix + j]) {
          ops.push({
            type: "equal",
            beforeIdx: prefix + i,
            afterIdx: prefix + j,
            line: afterLines[prefix + j],
          });
          i++;
          j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          ops.push({
            type: "delete",
            beforeIdx: prefix + i,
            afterIdx: prefix + j,
            line: beforeLines[prefix + i],
          });
          i++;
        } else {
          ops.push({
            type: "insert",
            beforeIdx: prefix + i,
            afterIdx: prefix + j,
            line: afterLines[prefix + j],
          });
          j++;
        }
      }
      while (i < midM) {
        ops.push({
          type: "delete",
          beforeIdx: prefix + i,
          afterIdx: prefix + j,
          line: beforeLines[prefix + i],
        });
        i++;
      }
      while (j < midN) {
        ops.push({
          type: "insert",
          beforeIdx: prefix + i,
          afterIdx: prefix + j,
          line: afterLines[prefix + j],
        });
        j++;
      }
    }
  }

  for (let s = 0; s < suffix; s++) {
    const bIdx = totalM - suffix + s;
    const aIdx = totalN - suffix + s;
    ops.push({ type: "equal", beforeIdx: bIdx, afterIdx: aIdx, line: afterLines[aIdx] });
  }

  return ops;
}

/**
 * Groups contiguous delete/insert operations into reviewable hunks
 * using 1-based line numbers for Monaco decorations and view zones.
 */
export function computeLineDiffHunks(before: string, after: string): DiffHunk[] {
  if (before === after) return [];
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const ops = computeLineOps(beforeLines, afterLines);

  const hunks: DiffHunk[] = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === "equal") {
      idx++;
      continue;
    }

    const removedLines: string[] = [];
    const addedLines: string[] = [];
    let beforeStart = -1;
    let beforeEnd = -1;
    let afterStart = -1;
    let afterEnd = -1;
    const anchorAfter = ops[idx].afterIdx + 1;
    const anchorBefore = ops[idx].beforeIdx + 1;

    while (idx < ops.length && ops[idx].type !== "equal") {
      const op = ops[idx];
      if (op.type === "delete") {
        if (beforeStart === -1) beforeStart = op.beforeIdx + 1;
        beforeEnd = op.beforeIdx + 1;
        removedLines.push(op.line);
      } else {
        if (afterStart === -1) afterStart = op.afterIdx + 1;
        afterEnd = op.afterIdx + 1;
        addedLines.push(op.line);
      }
      idx++;
    }

    const finalBeforeStart = beforeStart === -1 ? anchorBefore : beforeStart;
    const finalBeforeEnd = beforeEnd === -1 ? anchorBefore - 1 : beforeEnd;
    const finalAfterStart = afterStart === -1 ? anchorAfter : afterStart;
    const finalAfterEnd = afterEnd === -1 ? anchorAfter - 1 : afterEnd;

    const sig = `${finalAfterStart}:${removedLines.join("\n")}\u0000${addedLines.join("\n")}`;
    hunks.push({
      id: sig,
      beforeStartLine: finalBeforeStart,
      beforeEndLine: finalBeforeEnd,
      afterStartLine: finalAfterStart,
      afterEndLine: finalAfterEnd,
      removedLines,
      addedLines,
    });
  }

  return hunks;
}

/**
 * Reverts a single diff hunk (by index) in `current` back to its `before` lines,
 * leaving all other hunks intact and preserving original line endings.
 */
export function revertDiffHunk(before: string, current: string, hunkIndex: number): string {
  const hunks = computeLineDiffHunks(before, current);
  const target = hunks[hunkIndex];
  if (!target) return current;

  const eol = detectEol(current || before);
  const currentLines = splitLines(current);
  const startZero = Math.max(0, target.afterStartLine - 1);
  const deleteCount = target.addedLines.length;
  const result = [
    ...currentLines.slice(0, startZero),
    ...target.removedLines,
    ...currentLines.slice(startZero + deleteCount),
  ];
  return result.join(eol);
}

/**
 * Applies a single diff hunk (by index) from `current` onto `before` so the baseline
 * advances cleanly when a reviewer clicks "Keep" on that hunk.
 */
export function applyDiffHunk(before: string, current: string, hunkIndex: number): string {
  const hunks = computeLineDiffHunks(before, current);
  const target = hunks[hunkIndex];
  if (!target) return before;

  const eol = detectEol(before || current);
  const beforeLines = splitLines(before);
  const startZero = Math.max(0, target.beforeStartLine - 1);
  const deleteCount = target.removedLines.length;
  const result = [
    ...beforeLines.slice(0, startZero),
    ...target.addedLines,
    ...beforeLines.slice(startZero + deleteCount),
  ];
  return result.join(eol);
}
