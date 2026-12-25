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

interface EditOp {
  type: "equal" | "delete" | "insert";
  beforeIdx: number;
  afterIdx: number;
  line: string;
}

/**
 * Computes line-level edit operations using LCS dynamic programming
 * (bounded gracefully for large files).
 */
function computeLineOps(beforeLines: string[], afterLines: string[]): EditOp[] {
  const m = beforeLines.length;
  const n = afterLines.length;

  // Guard against extreme file sizes by falling back to whole-file single hunk
  if (m * n > 2_000_000) {
    const ops: EditOp[] = [];
    for (let i = 0; i < m; i++) {
      ops.push({ type: "delete", beforeIdx: i, afterIdx: 0, line: beforeLines[i] });
    }
    for (let j = 0; j < n; j++) {
      ops.push({ type: "insert", beforeIdx: m, afterIdx: j, line: afterLines[j] });
    }
    return ops;
  }

  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (beforeLines[i] === afterLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops: EditOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (beforeLines[i] === afterLines[j]) {
      ops.push({ type: "equal", beforeIdx: i, afterIdx: j, line: afterLines[j] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "delete", beforeIdx: i, afterIdx: j, line: beforeLines[i] });
      i++;
    } else {
      ops.push({ type: "insert", beforeIdx: i, afterIdx: j, line: afterLines[j] });
      j++;
    }
  }
  while (i < m) {
    ops.push({ type: "delete", beforeIdx: i, afterIdx: j, line: beforeLines[i] });
    i++;
  }
  while (j < n) {
    ops.push({ type: "insert", beforeIdx: i, afterIdx: j, line: afterLines[j] });
    j++;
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
 * leaving all other hunks intact.
 */
export function revertDiffHunk(before: string, current: string, hunkIndex: number): string {
  const hunks = computeLineDiffHunks(before, current);
  const target = hunks[hunkIndex];
  if (!target) return current;

  const currentLines = splitLines(current);
  const startZero = Math.max(0, target.afterStartLine - 1);
  const deleteCount = target.addedLines.length;
  currentLines.splice(startZero, deleteCount, ...target.removedLines);
  return currentLines.join("\n");
}
