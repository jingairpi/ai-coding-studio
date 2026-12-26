export interface RubricDim {
  key: string;
  name: string;
  description: string;
  weight: number;
  phaseId?: string;
  anchors: Record<"1" | "2" | "3" | "4", string>;
}

export interface HiddenPhaseItem {
  id: string;
  title: string;
  files: Array<{ path: string; content: string; readOnly: boolean }>;
}

export interface DimensionOverride {
  score?: number;
  note: string;
}

export interface SessionDetail {
  id: string;
  candidateName: string;
  candidateEmail: string;
  status: string;
  evaluationEpoch: number;
  inviteToken: string;
  hasCandidateBinding: boolean;
  candidateOnline: boolean;
  candidateActiveFile: string | null;
  endedByInterviewer: boolean;
  codingModel: { name: string; provider: string; modelId: string };
  evaluatorModel: { name: string; provider: string; modelId: string };
  problemVersion: number;
  problemSnapshot: {
    title: string;
    language: string;
    difficulty: string;
    descriptionMd: string;
    hiddenPhases?: HiddenPhaseItem[];
  };
  revealedPhaseIds: string[];
  rubricSnapshot: RubricDim[];
  followUpPrompts: Array<{ id: string; text: string; sentAt: string; authorName: string }>;
  remainingSec: number;
  aiTurnsUsed: number;
  aiTokensUsed: number;
  estimatedCodingCostUsd: number;
  files: Array<{ path: string; content: string; readOnly: boolean; updatedAt: string }>;
  snapshots: Array<{
    id: string;
    seq: number;
    trigger: string;
    files: Array<{ path: string; content: string; readOnly: boolean }>;
    diffSummary: { filesChanged: number; linesAdded: number; linesRemoved: number };
    createdAt: string;
  }>;
  aiMessages: Array<{
    id: string;
    seq: number;
    role: string;
    content: string;
    planMode?: boolean;
    inputTokens: number;
    outputTokens: number;
    appliedCount: number;
    hunksKept?: number;
    hunksUndone?: number;
    createdAt: string;
  }>;
  runs: Array<{
    id: string;
    seq: number;
    kind: string;
    status: string;
    sandboxMode: string;
    passedCount: number;
    totalCount: number;
    durationMs: number;
    stdout: string;
    stderr: string;
    createdAt: string;
  }>;
  notes: Array<{
    id: string;
    elapsedSec: number;
    rubricDimensionKey: string | null;
    content: string;
    author: { name: string };
    createdAt: string;
  }>;
  timeline: Array<{
    id: string;
    seq: number;
    type: string;
    actorRole: string;
    payload: Record<string, unknown>;
    createdAt: string;
  }>;
  evaluation: {
    id: string;
    evaluationEpoch?: number;
    status: string;
    errorMessage: string | null;
    deterministicMetrics: Record<string, number | boolean | string>;
    aiDimensionScores: Array<{
      dimensionKey: string;
      score: number;
      rationale: string;
      evidenceRefs: string[];
      insufficientEvidence?: boolean;
    }>;
    aiWeightedScore: number | null;
    aiSummary: string;
    aiStrengths: string[];
    aiRisks: string[];
    openQuestions?: string[];
    evaluatorCostUsd: number;
    interviewerOverrides: Array<{ dimensionKey: string; score: number; note?: string }>;
    finalWeightedScore: number | null;
    humanAiDelta: number | null;
    interviewerSummary: string | null;
    decision: string | null;
    decisionRationale: string | null;
    decidedBy: { name: string } | null;
    decidedAt: string | null;
  } | null;
}
