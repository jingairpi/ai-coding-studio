import type { CodeFile } from "./types.ts";

export interface DiffSummary {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

function splitLines(content: string): string[] {
  if (!content) return [];
  return content.replace(/\r\n/g, "\n").split("\n");
}

/**
 * Computes line-level additions/removals and a concise unified diff representation
 * between starter files and current workspace files.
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

  for (const path of allPaths) {
    const before = baseMap.get(path) ?? "";
    const after = currMap.get(path) ?? "";
    if (before === after) continue;

    filesChanged += 1;
    const beforeLines = splitLines(before);
    const afterLines = splitLines(after);

    const beforeSet = new Map<string, number>();
    for (const line of beforeLines) {
      beforeSet.set(line, (beforeSet.get(line) ?? 0) + 1);
    }
    const afterSet = new Map<string, number>();
    for (const line of afterLines) {
      afterSet.set(line, (afterSet.get(line) ?? 0) + 1);
    }

    const diffLines: string[] = [`--- a/${path}`, `+++ b/${path}`];
    const maxLen = Math.max(beforeLines.length, afterLines.length);
    for (let i = 0; i < maxLen; i++) {
      const b = beforeLines[i];
      const a = afterLines[i];
      if (b === a) {
        if (b !== undefined) diffLines.push(` ${i + 1}: ${b}`);
      } else {
        if (b !== undefined) {
          linesRemoved += 1;
          diffLines.push(`-${i + 1}: ${b}`);
        }
        if (a !== undefined) {
          linesAdded += 1;
          diffLines.push(`+${i + 1}: ${a}`);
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
