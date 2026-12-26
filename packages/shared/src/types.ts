import { z } from "zod";

export const UserRoleSchema = z.enum(["ADMIN", "INTERVIEWER"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const ActorRoleSchema = z.enum(["ADMIN", "INTERVIEWER", "CANDIDATE", "SYSTEM"]);
export type ActorRole = z.infer<typeof ActorRoleSchema>;

export const LanguageSchema = z.enum(["python", "typescript", "go"]);
export type Language = z.infer<typeof LanguageSchema>;

export const DifficultySchema = z.enum(["EASY", "MEDIUM", "HARD"]);
export type Difficulty = z.infer<typeof DifficultySchema>;

export const ModelProviderSchema = z.enum([
  "OPENAI",
  "ANTHROPIC",
  "GOOGLE",
  "OPENAI_COMPATIBLE",
  "MOCK",
]);
export type ModelProvider = z.infer<typeof ModelProviderSchema>;

export const ModelRoleScopeSchema = z.enum(["CODING", "EVALUATOR", "BOTH"]);
export type ModelRoleScope = z.infer<typeof ModelRoleScopeSchema>;

export const SessionStatusSchema = z.enum([
  "SCHEDULED",
  "LOBBY",
  "ACTIVE",
  "SUBMITTED",
  "TIMED_OUT",
  "EVALUATING",
  "EVALUATION_FAILED",
  "REVIEWED",
  "DECIDED",
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const HiringDecisionSchema = z.enum([
  "STRONG_HIRE",
  "HIRE",
  "LEAN_HIRE",
  "LEAN_NO_HIRE",
  "NO_HIRE",
]);
export type HiringDecision = z.infer<typeof HiringDecisionSchema>;

export const TimelineEventTypeSchema = z.enum([
  "STATUS_CHANGED",
  "FILE_SAVED",
  "SNAPSHOT_CREATED",
  "AI_PROMPT",
  "AI_RESPONSE",
  "AI_CODE_APPLIED",
  "AI_HUNK_REVIEWED",
  "AI_ERROR",
  "RUN_STARTED",
  "RUN_COMPLETED",
  "INTEGRITY_SIGNAL",
  "NOTE_ADDED",
  "TIME_EXTENDED",
  "FOLLOWUP_SENT",
  "PHASE_REVEALED",
  "CANDIDATE_PRESENCE",
  "INTERVIEW_ENDED",
  "INTERVIEW_RESUMED",
  "BINDING_RESET",
  "EVALUATION_COMPLETED",
  "EVALUATION_FAILED",
  "DECISION_SUBMITTED",
]);
export type TimelineEventType = z.infer<typeof TimelineEventTypeSchema>;

export const CodeFileSchema = z.object({
  path: z.string().min(1).max(200),
  content: z.string(),
  readOnly: z.boolean().default(false),
  phaseId: z.string().min(1).max(64).optional(),
});
export type CodeFile = z.infer<typeof CodeFileSchema>;

const nonBlank = (value: string) => value.trim().length > 0;

/**
 * Backward-compatible schema for persisted `rubricSnapshotJson` on existing sessions
 * (evaluation, manual decision, and export must never fail on legacy whitespace-only fields).
 */
export const RubricDimensionSchema = z.object({
  key: z.string().min(1).max(64).regex(/^[a-z0-9_]+$/),
  name: z.string().min(1).max(120),
  description: z.string().min(1).max(500),
  weight: z.number().positive().max(100),
  phaseId: z.string().min(1).max(64).optional(),
  anchors: z.object({
    "1": z.string().min(1),
    "2": z.string().min(1),
    "3": z.string().min(1),
    "4": z.string().min(1),
  }),
});
export type RubricDimension = z.infer<typeof RubricDimensionSchema>;

function withRubricInvariants<T extends z.ZodType<RubricDimension>>(dimSchema: T) {
  return z
    .array(dimSchema)
    .min(1)
    .refine(
      (dims) => {
        const sum = dims.reduce((acc, d) => acc + d.weight, 0);
        return Math.abs(sum - 100) < 0.01;
      },
      { message: "Rubric dimension weights must sum to 100" }
    )
    .refine(
      (dims) => new Set(dims.map((d) => d.key)).size === dims.length,
      { message: "Rubric dimension keys must be unique" }
    )
    .refine(
      (dims) => dims.some((d) => !d.phaseId),
      { message: "Rubric must include at least one base dimension without phaseId" }
    );
}

export const RubricSchema = withRubricInvariants(RubricDimensionSchema);
export type Rubric = z.infer<typeof RubricSchema>;

/**
 * Strict authoring schema for new exercises, JSON imports, folder sync, and rubric templates.
 */
export const StrictRubricDimensionSchema = RubricDimensionSchema.extend({
  name: z.string().min(1).max(120).refine(nonBlank, "Rubric dimension name must not be blank"),
  description: z
    .string()
    .min(1)
    .max(500)
    .refine(nonBlank, "Rubric dimension description must not be blank"),
  anchors: z.object({
    "1": z.string().min(1).refine(nonBlank, "Rubric anchor 1 must not be blank"),
    "2": z.string().min(1).refine(nonBlank, "Rubric anchor 2 must not be blank"),
    "3": z.string().min(1).refine(nonBlank, "Rubric anchor 3 must not be blank"),
    "4": z.string().min(1).refine(nonBlank, "Rubric anchor 4 must not be blank"),
  }),
});

export const StrictRubricSchema = withRubricInvariants(StrictRubricDimensionSchema);

export const FrozenModelConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: ModelProviderSchema,
  modelId: z.string(),
  baseUrl: z.string().nullable().optional(),
  temperature: z.number(),
  maxOutputTokens: z.number().int(),
  inputCostPer1k: z.number(),
  outputCostPer1k: z.number(),
});
export type FrozenModelConfig = z.infer<typeof FrozenModelConfigSchema>;

export const AiPolicySnapshotSchema = z.object({
  systemPrompt: z.string().min(1),
  maxTurns: z.number().int().min(1).max(200),
  maxTokens: z.number().int().min(500).max(500000),
  allowFileContext: z.boolean().default(true),
  codingModel: FrozenModelConfigSchema.optional(),
  evaluatorModel: FrozenModelConfigSchema.optional(),
});
export type AiPolicySnapshot = z.infer<typeof AiPolicySnapshotSchema>;

export const HiddenPhaseSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(160),
  files: z.array(CodeFileSchema).min(1),
});
export type HiddenPhase = z.infer<typeof HiddenPhaseSchema>;

export const BrandConfigSchema = z.object({
  appName: z.string().min(1).max(80).default("AI Interview Studio"),
  tagline: z.string().min(1).max(160).default("Technical Assessment Platform"),
  logoUrl: z.string().max(262_144).nullable().optional(),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#4f46e5"),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#059669"),
  surfaceColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#f8fafc"),
  ideSurfaceColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#0f172a"),
});
export type BrandConfig = z.infer<typeof BrandConfigSchema>;

export const ProblemSnapshotSchema = z.object({
  title: z.string(),
  slug: z.string(),
  descriptionMd: z.string(),
  assistantContext: z.string().default(""),
  language: LanguageSchema,
  difficulty: DifficultySchema,
  version: z.number().int().min(1),
  starterFiles: z.array(CodeFileSchema),
  visibleTests: z.array(CodeFileSchema),
  hiddenTests: z.array(CodeFileSchema),
  hiddenPhases: z.array(HiddenPhaseSchema).default([]),
});
export type ProblemSnapshot = z.infer<typeof ProblemSnapshotSchema>;

export const TestCaseResultSchema = z.object({
  name: z.string(),
  passed: z.boolean(),
  durationMs: z.number().optional(),
  error: z.string().optional(),
});
export type TestCaseResult = z.infer<typeof TestCaseResultSchema>;

export const DeterministicMetricsSchema = z.object({
  visiblePassed: z.number().int().min(0),
  visibleTotal: z.number().int().min(0),
  visiblePassRate: z.number().min(0).max(1),
  visibleStatus: z.string().optional(),
  hiddenApplicable: z.boolean().optional(),
  hiddenStatus: z.string().optional(),
  hiddenPassed: z.number().int().min(0),
  hiddenTotal: z.number().int().min(0),
  hiddenPassRate: z.number().min(0).max(1),
  sandboxUnavailable: z.boolean().default(false),
  totalRuns: z.number().int().min(0),
  timeSpentSec: z.number().int().min(0),
  filesModified: z.number().int().min(0),
  linesAdded: z.number().int().min(0),
  linesRemoved: z.number().int().min(0),
  aiTurnsUsed: z.number().int().min(0),
  aiTokensUsed: z.number().int().min(0),
  estimatedCodingCostUsd: z.number().min(0),
  aiApplyCount: z.number().int().min(0),
  hunksKept: z.number().int().min(0).default(0),
  hunksUndone: z.number().int().min(0).default(0),
  planModeTurns: z.number().int().min(0).default(0),
  postApplyEditCount: z.number().int().min(0),
  largePasteCount: z.number().int().min(0),
  tabBlurCount: z.number().int().min(0),
});
export type DeterministicMetrics = z.infer<typeof DeterministicMetricsSchema>;

export const AiDimensionScoreSchema = z
  .object({
    dimensionKey: z.string().min(1),
    score: z.number().int().min(1).max(4),
    rationale: z.string().min(1),
    evidenceRefs: z.array(z.string().min(1)),
    insufficientEvidence: z.boolean().optional(),
  })
  .refine((d) => d.evidenceRefs.length >= 1 || d.insufficientEvidence === true, {
    message: "Dimension must include at least one verified evidenceRef or set insufficientEvidence=true",
  });
export type AiDimensionScore = z.infer<typeof AiDimensionScoreSchema>;

export const AiEvaluationOutputSchema = z.object({
  dimensions: z.array(AiDimensionScoreSchema).min(1),
  summary: z.string().min(1),
  strengths: z.array(z.string().min(1)),
  risks: z.array(z.string().min(1)),
  openQuestionsForDebrief: z.array(z.string().min(1)).default([]),
});
export type AiEvaluationOutput = z.infer<typeof AiEvaluationOutputSchema>;

export const InterviewerOverrideSchema = z.object({
  dimensionKey: z.string().min(1),
  score: z.number().int().min(1).max(4),
  note: z.string().optional(),
});
export type InterviewerOverride = z.infer<typeof InterviewerOverrideSchema>;

export const FollowUpPromptSchema = z.object({
  id: z.string(),
  text: z.string().min(1),
  sentAt: z.string(),
  authorName: z.string(),
});
export type FollowUpPrompt = z.infer<typeof FollowUpPromptSchema>;

export const CreateModelProfileSchema = z.object({
  name: z.string().min(1).max(100),
  provider: ModelProviderSchema,
  modelId: z.string().min(1).max(120),
  roleScope: ModelRoleScopeSchema.default("BOTH"),
  baseUrl: z.string().url().optional().or(z.literal("")),
  apiKeyEnvVar: z.string().max(80).optional().or(z.literal("")),
  apiKey: z.string().max(400).optional().or(z.literal("")),
  temperature: z.number().min(0).max(2).default(0.2),
  maxOutputTokens: z.number().int().min(128).max(32000).default(2048),
  inputCostPer1k: z.number().min(0).default(0),
  outputCostPer1k: z.number().min(0).default(0),
  enabled: z.boolean().default(true),
});

export const CreateSessionSchema = z.object({
  candidateName: z.string().min(1).max(120),
  candidateEmail: z.string().email(),
  problemId: z.string().min(1),
  codingModelId: z.string().optional(),
  evaluatorModelId: z.string().optional(),
  durationMin: z.number().int().min(5).max(180).optional(),
  maxAiTurns: z.number().int().min(1).max(200).optional(),
  maxAiTokens: z.number().int().min(1000).max(500000).optional(),
  systemPrompt: z.string().min(10).optional(),
});

export const SubmitDecisionSchema = z.object({
  overrides: z
    .array(InterviewerOverrideSchema)
    .default([])
    .refine(
      (list) => new Set(list.map((o) => o.dimensionKey)).size === list.length,
      { message: "Duplicate dimensionKey in overrides is not allowed" }
    ),
  interviewerSummary: z.string().trim().min(1).max(4000),
  decision: HiringDecisionSchema,
  decisionRationale: z.string().trim().min(1).max(4000),
  expectedEvaluationEpoch: z.number().int().min(0).optional(),
});

export function parseJsonWithSchema<S extends z.ZodTypeAny>(raw: string, schema: S): z.output<S> {
  const parsed: unknown = JSON.parse(raw);
  return schema.parse(parsed);
}
