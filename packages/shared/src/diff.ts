import { computeLineDiffHunks } from "./line-diff.ts";
import type { CodeFile } from "./types.ts";

export interface DiffSummary {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

/**
 * Computes true LCS-based line additions/removals and a concise contextual unified diff
 * between base files and current workspace files.
 */
export function computeWorkspaceDiff(
  baseFiles: ReadonlyArray<CodeFile>,
  currentFiles: ReadonlyArray<CodeFile>
): { summary: DiffSummary; unifiedDiff: string } {
  const baseMap = new Map(baseFiles.map((f) => [f.path, f.content]));
  const currMap = new Map(currentFiles.map((f) => [f.path, f.content]));
  const allPaths = Array.from(new Set([...baseMap.keys(), ...currMap.keys()])).sort();

  let filesChanged = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  const chunks: string[] = [];

  for (const filePath of allPaths) {
    const inBase = baseMap.has(filePath);
    const inCurr = currMap.has(filePath);
    const before = baseMap.get(filePath) ?? "";
    const after = currMap.get(filePath) ?? "";
    if (inBase === inCurr && before === after) continue;

    filesChanged += 1;
    const hunks = computeLineDiffHunks(before, after);
    const afterLines = after ? after.replace(/\r\n/g, "\n").split("\n") : [];
    const diffLines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];

    for (const hunk of hunks) {
      linesRemoved += hunk.removedLines.length;
      linesAdded += hunk.addedLines.length;
      diffLines.push(
        `@@ -${hunk.beforeStartLine},${hunk.removedLines.length} +${hunk.afterStartLine},${hunk.addedLines.length} @@`
      );
      // Include up to 2 lines of preceding context for readability
      const ctxStart = Math.max(1, hunk.afterStartLine - 2);
      for (let ln = ctxStart; ln < hunk.afterStartLine; ln++) {
        if (afterLines[ln - 1] !== undefined) {
          diffLines.push(` ${ln}: ${afterLines[ln - 1]}`);
        }
      }
      for (let i = 0; i < hunk.removedLines.length; i++) {
        diffLines.push(`-${hunk.beforeStartLine + i}: ${hunk.removedLines[i]}`);
      }
      for (let i = 0; i < hunk.addedLines.length; i++) {
        diffLines.push(`+${hunk.afterStartLine + i}: ${hunk.addedLines[i]}`);
      }
      // Include up to 2 lines of trailing context
      const trailingStart = hunk.afterEndLine + 1;
      const trailingEnd = Math.min(afterLines.length, trailingStart + 1);
      for (let ln = trailingStart; ln <= trailingEnd; ln++) {
        if (afterLines[ln - 1] !== undefined) {
          diffLines.push(` ${ln}: ${afterLines[ln - 1]}`);
        }
      }
    }

    chunks.push(diffLines.join("\n"));
  }

  return {
    summary: { filesChanged, linesAdded, linesRemoved },
    unifiedDiff: chunks.join("\n\n"),
  };
}
