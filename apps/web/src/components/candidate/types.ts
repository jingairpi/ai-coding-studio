export interface CandidateFile {
  path: string;
  content: string;
  readOnly: boolean;
  updatedAt: string;
}

export interface CandidateChatMsg {
  id: string;
  seq: number;
  role: "USER" | "ASSISTANT";
  content: string;
  planMode?: boolean;
  clientRequestId?: string | null;
  appliedCount: number;
  hunksKept?: number;
  hunksUndone?: number;
  createdAt: string;
}

export interface CandidateRun {
  id: string;
  seq: number;
  status: string;
  sandboxMode: string;
  passedCount: number;
  totalCount: number;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  testNameFilter?: string | null;
  testCases: Array<{ name: string; passed: boolean; durationMs?: number; error?: string }>;
  createdAt: string;
}

export interface CandidateSessionDTO {
  sessionId: string;
  candidateName: string;
  status: string;
  endedByInterviewer?: boolean;
  durationSec: number;
  extraTimeSec: number;
  expiresAt: string | null;
  remainingSec: number;
  submittedAt: string | null;
  problem: {
    title: string;
    slug: string;
    descriptionMd: string;
    language: string;
    difficulty: string;
    version: number;
  };
  revealedPhases?: Array<{ id: string; title: string; filePaths: string[] }>;
  aiBudget: {
    modelDisplayName: string;
    allowFileContext: boolean;
    maxTurns: number;
    turnsUsed: number;
    turnsRemaining: number;
    maxTokens: number;
    tokensUsed: number;
    tokensRemaining: number;
  };
  followUpPrompts: Array<{ id: string; text: string; sentAt: string; authorName: string }>;
  files: CandidateFile[];
  aiMessages: CandidateChatMsg[];
  visibleRuns: CandidateRun[];
}

export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

export function parseCodeBlocks(
  content: string
): Array<{ type: "text" | "code"; text: string; lang?: string }> {
  const parts: Array<{ type: "text" | "code"; text: string; lang?: string }> = [];
  const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: "text", text: content.slice(lastIndex, match.index) });
    }
    parts.push({ type: "code", lang: match[1] || "", text: match[2].replace(/\n$/, "") });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < content.length) {
    parts.push({ type: "text", text: content.slice(lastIndex) });
  }
  return parts;
}
