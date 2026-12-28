import { z } from "zod";
import { sanitizeWorkspacePath } from "./security.ts";
import {
  CodeFileSchema,
  DifficultySchema,
  HiddenPhaseSchema,
  LanguageSchema,
  StrictRubricDimensionSchema,
  StrictRubricSchema,
  type CodeFile,
  type HiddenPhase,
  type RubricDimension,
} from "./types.ts";

export const RubricTemplateSchema = z.object({
  id: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/),
  name: z.string().min(2).max(120),
  description: z.string().min(4).max(500),
  dimensions: StrictRubricSchema,
});
export type RubricTemplate = z.infer<typeof RubricTemplateSchema>;

export const ExercisePackageSchema = z.object({
  slug: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/),
  title: z.string().min(3).max(160),
  descriptionMd: z.string().min(10),
  assistantContext: z.string().max(12000).default(""),
  language: LanguageSchema,
  difficulty: DifficultySchema.default("MEDIUM"),
  defaultDurationMin: z.number().int().min(5).max(180).default(45),
  starterFiles: z.array(CodeFileSchema).min(1),
  visibleTests: z.array(CodeFileSchema).min(1),
  hiddenTests: z.array(CodeFileSchema).default([]),
  hiddenPhases: z.array(HiddenPhaseSchema).default([]),
  rubric: StrictRubricSchema,
  defaultCodingModelId: z.string().nullable().optional(),
  defaultSystemPrompt: z
    .string()
    .min(10)
    .default(
      "You are an AI pair-programming assistant in a technical coding interview. Help the candidate reason through invariants, edge cases, and trade-offs concisely."
    ),
  defaultMaxAiTurns: z.number().int().min(1).max(200).default(20),
  defaultMaxAiTokens: z.number().int().min(1000).max(500000).default(45000),
  // Optional metadata for authoring / validation (never exposed to candidates)
  tags: z.array(z.string().min(1).max(40)).max(12).optional(),
  interviewerGuideMd: z.string().max(40000).optional(),
  referenceSolution: z.array(CodeFileSchema).optional(),
});

export type ExercisePackageInput = z.input<typeof ExercisePackageSchema>;
export type ExercisePackage = z.infer<typeof ExercisePackageSchema>;

export interface NormalizedExercise {
  slug: string;
  title: string;
  descriptionMd: string;
  assistantContext: string;
  language: ExercisePackage["language"];
  difficulty: ExercisePackage["difficulty"];
  defaultDurationMin: number;
  starterFiles: CodeFile[];
  visibleTests: CodeFile[];
  hiddenTests: CodeFile[];
  hiddenPhases: HiddenPhase[];
  rubric: RubricDimension[];
  defaultCodingModelId: string | null;
  defaultSystemPrompt: string;
  defaultMaxAiTurns: number;
  defaultMaxAiTokens: number;
  tags: string[];
  interviewerGuideMd?: string;
  referenceSolution?: CodeFile[];
}

function assertUniquePaths(files: Array<{ path: string }>, label: string): void {
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.path)) {
      throw new Error(`Duplicate file path "${f.path}" in ${label}`);
    }
    seen.add(f.path);
  }
}

export function assertNoPathHierarchyCollisions(allPaths: string[]): void {
  const unique = Array.from(new Set(allPaths)).sort();
  for (let i = 0; i < unique.length; i += 1) {
    const a = unique[i];
    for (let j = i + 1; j < unique.length; j += 1) {
      const b = unique[j];
      if (!b.startsWith(`${a}/`)) {
        if (!b.startsWith(a)) break;
        continue;
      }
      throw new Error(
        `File path hierarchy collision: "${a}" cannot coexist with descendant path "${b}"`
      );
    }
  }
}

export const MAX_EXERCISE_PACKAGE_TAR_BYTES = 262_144;

const textEncoder = new TextEncoder();
function utf8ByteLength(s: string): number {
  return textEncoder.encode(s).length;
}

/**
 * Exact upper-bound PAX+USTAR tar entry size for a single file, matching
 * `buildTarBuffer()` in `@ais/sandbox` (including multi-block PAX records for
 * long multibyte UTF-8 paths and 512-byte content padding).
 */
export function estimateTarEntryBytes(pathStr: string, contentBytes: number): number {
  const pathBytes = utf8ByteLength(pathStr);
  // Matches buildTarBuffer() in @ais/sandbox: emits PAX blocks for paths > 99 bytes OR any non-ASCII char.
  const needsPax = pathBytes > 99 || /[^\x20-\x7e]/.test(pathStr);
  const paxBlocks = needsPax ? 512 + Math.ceil((pathBytes + 16) / 512) * 512 : 0;
  const ustarHeader = 512;
  const contentBlocks = Math.ceil(contentBytes / 512) * 512;
  return paxBlocks + ustarHeader + contentBlocks;
}

/**
 * Computes the worst-case Kubernetes sandbox PAX tar footprint of an exercise package:
 * ALL starterFiles + visibleTests + hiddenTests + all hiddenPhases[].files (plus 512 B
 * worst-case content-block rounding growth per editable official file) + the generated
 * test runner script (which embeds all official test paths as JSON).
 * Bounded to `MAX_EXERCISE_PACKAGE_TAR_BYTES` (256 KiB) so adding up to 550 KB of candidate
 * edits across <= 50 candidate-created files (<= 50 * 2,560 B tar overhead) + 1,024 B EOF
 * trailer is guaranteed <= 941,168 B < 1,048,576 B (Kubernetes 1 MiB ConfigMap limit).
 */
export function estimateExerciseArchiveBytes(pkg: {
  starterFiles: ReadonlyArray<Pick<CodeFile, "path" | "content" | "readOnly">>;
  visibleTests: ReadonlyArray<Pick<CodeFile, "path" | "content">>;
  hiddenTests: ReadonlyArray<Pick<CodeFile, "path" | "content">>;
  hiddenPhases?: ReadonlyArray<{
    files: ReadonlyArray<Pick<CodeFile, "path" | "content" | "readOnly">>;
  }>;
}): number {
  const officialEditableFiles = [
    ...pkg.starterFiles.filter((f) => !f.readOnly),
    ...(pkg.hiddenPhases ?? []).flatMap((ph) => ph.files.filter((f) => !f.readOnly)),
  ];
  const officialReadOnlyFiles = [
    ...pkg.starterFiles.filter((f) => f.readOnly),
    ...(pkg.hiddenPhases ?? []).flatMap((ph) => ph.files.filter((f) => f.readOnly)),
    ...pkg.visibleTests,
    ...pkg.hiddenTests,
  ];
  const filesTarBytes =
    officialEditableFiles.reduce(
      // Reserve +512 B per editable official file for worst-case 0->1 byte content-block growth
      (sum, f) => sum + estimateTarEntryBytes(f.path, utf8ByteLength(f.content)) + 512,
      0
    ) +
    officialReadOnlyFiles.reduce(
      (sum, f) => sum + estimateTarEntryBytes(f.path, utf8ByteLength(f.content)),
      0
    );
  // Base runner template (<= 12 KiB) + JSON-escaped official test paths embedded in runner
  const officialTests = [...pkg.visibleTests, ...pkg.hiddenTests];
  const embeddedTestPathsBytes = officialTests.reduce(
    (sum, t) => sum + utf8ByteLength(JSON.stringify(t.path)) + 2,
    16
  );
  const runnerTarBytes = estimateTarEntryBytes(
    "_ais_runner.mjs",
    12_288 + embeddedTestPathsBytes
  );
  return filesTarBytes + runnerTarBytes;
}

/**
 * Single authoritative normalization & invariant validator shared across:
 * - Admin Problem Create / Patch / Import APIs
 * - Git-backed CLI sync & validation scripts
 * - Database seeders
 */
export function normalizeAndValidateExercise(raw: unknown): NormalizedExercise {
  const parsed = ExercisePackageSchema.parse(raw);

  const starterFiles: CodeFile[] = parsed.starterFiles.map((f) => ({
    path: sanitizeWorkspacePath(f.path),
    content: f.content,
    readOnly: Boolean(f.readOnly),
  }));
  const visibleTests: CodeFile[] = parsed.visibleTests.map((f) => ({
    path: sanitizeWorkspacePath(f.path),
    content: f.content,
    readOnly: true,
  }));
  const hiddenTests: CodeFile[] = parsed.hiddenTests.map((f) => ({
    path: sanitizeWorkspacePath(f.path),
    content: f.content,
    readOnly: true,
    ...(f.phaseId ? { phaseId: f.phaseId } : {}),
  }));
  const hiddenPhases: HiddenPhase[] = parsed.hiddenPhases.map((ph) => ({
    id: ph.id,
    title: ph.title,
    files: ph.files.map((f) => ({
      path: sanitizeWorkspacePath(f.path),
      content: f.content,
      readOnly: Boolean(f.readOnly),
    })),
  }));
  const referenceSolution = parsed.referenceSolution
    ? parsed.referenceSolution.map((f) => ({
        path: sanitizeWorkspacePath(f.path),
        content: f.content,
        readOnly: Boolean(f.readOnly),
      }))
    : undefined;

  assertUniquePaths(starterFiles, "starterFiles");
  assertUniquePaths(visibleTests, "visibleTests");
  assertUniquePaths(hiddenTests, "hiddenTests");
  if (referenceSolution) {
    assertUniquePaths(referenceSolution, "referenceSolution");
  }

  if (!starterFiles.some((f) => !f.readOnly)) {
    throw new Error("starterFiles must contain at least one editable (non-readOnly) file");
  }

  // Ensure hidden phase IDs are unique and read-only phase files do not conflict across phases
  // (conflicting readOnly contents across phases would make reveal order A->B vs B->A ambiguous)
  const phaseIds = new Set<string>();
  const readOnlyPhaseFiles = new Map<string, { phaseId: string; content: string }>();
  for (const ph of hiddenPhases) {
    if (phaseIds.has(ph.id)) {
      throw new Error(`Duplicate hiddenPhase id "${ph.id}"`);
    }
    phaseIds.add(ph.id);
    assertUniquePaths(ph.files, `hiddenPhases[${ph.id}].files`);
    for (const f of ph.files) {
      if (!f.readOnly) continue;
      const prior = readOnlyPhaseFiles.get(f.path);
      if (prior && prior.content !== f.content) {
        throw new Error(
          `hiddenPhases "${prior.phaseId}" and "${ph.id}" define conflicting readOnly content for "${f.path}" (ambiguous reveal order)`
        );
      }
      if (!prior) {
        readOnlyPhaseFiles.set(f.path, { phaseId: ph.id, content: f.content });
      }
    }
  }

  // Referential integrity: every phaseId referenced by hiddenTests or rubric must exist
  for (const t of hiddenTests) {
    if (t.phaseId && !phaseIds.has(t.phaseId)) {
      throw new Error(
        `hiddenTests file "${t.path}" references unknown phaseId "${t.phaseId}"`
      );
    }
  }
  for (const dim of parsed.rubric) {
    if (dim.phaseId && !phaseIds.has(dim.phaseId)) {
      throw new Error(
        `rubric dimension "${dim.key}" references unknown phaseId "${dim.phaseId}"`
      );
    }
  }

  // Ensure visibleTests and hiddenTests never share a path (would overwrite each other at eval time)
  const visiblePathSet = new Set(visibleTests.map((t) => t.path));
  for (const ht of hiddenTests) {
    if (visiblePathSet.has(ht.path)) {
      throw new Error(
        `hiddenTests file "${ht.path}" collides with visibleTests path "${ht.path}"`
      );
    }
  }

  // Ensure editable starter files do not collide with official test paths
  const officialTestPaths = new Set([
    ...visibleTests.map((t) => t.path),
    ...hiddenTests.map((t) => t.path),
  ]);
  const readOnlyStarterPaths = new Set(starterFiles.filter((f) => f.readOnly).map((f) => f.path));
  const editableStarterPaths = new Set(starterFiles.filter((f) => !f.readOnly).map((f) => f.path));
  for (const sf of starterFiles) {
    if (officialTestPaths.has(sf.path)) {
      throw new Error(
        `starterFiles path "${sf.path}" collides with an official test file path`
      );
    }
  }
  const seenPhaseFileModes = new Map<string, { phaseId: string; readOnly: boolean }>();
  for (const ph of hiddenPhases) {
    for (const pf of ph.files) {
      if (officialTestPaths.has(pf.path)) {
        throw new Error(
          `hiddenPhases[${ph.id}] file "${pf.path}" collides with an official test file path`
        );
      }
      if (readOnlyStarterPaths.has(pf.path) && !pf.readOnly) {
        throw new Error(
          `hiddenPhases[${ph.id}] file "${pf.path}" cannot turn read-only starter file editable`
        );
      }
      if (editableStarterPaths.has(pf.path) && pf.readOnly) {
        throw new Error(
          `hiddenPhases[${ph.id}] file "${pf.path}" cannot turn editable starter file read-only`
        );
      }
      const prevPhase = seenPhaseFileModes.get(pf.path);
      if (prevPhase && prevPhase.readOnly !== Boolean(pf.readOnly)) {
        throw new Error(
          `hiddenPhases[${ph.id}] file "${pf.path}" conflicts with hiddenPhases[${prevPhase.phaseId}] readOnly setting`
        );
      }
      if (!prevPhase) {
        seenPhaseFileModes.set(pf.path, { phaseId: ph.id, readOnly: Boolean(pf.readOnly) });
      }
    }
  }

  // Reject strict ancestor/descendant path collisions across ALL package file groups
  // (e.g. starter file `kv_store.py` vs unrevealed phase file `kv_store.py/sub.py`)
  assertNoPathHierarchyCollisions([
    ...starterFiles.map((f) => f.path),
    ...visibleTests.map((t) => t.path),
    ...hiddenTests.map((t) => t.path),
    ...hiddenPhases.flatMap((ph) => ph.files.map((f) => f.path)),
    ...(referenceSolution ? referenceSolution.map((f) => f.path) : []),
  ]);

  // Go exercises must include go.mod so `go test ./...` runs hermetically
  if (parsed.language === "go" && !starterFiles.some((f) => f.path === "go.mod")) {
    throw new Error('Go exercises must include a "go.mod" file in starterFiles');
  }

  // Enforce total package sandbox archive budget (256 KiB including exact PAX tar blocks and
  // generated runner size with embedded test paths) so starter + all visible/hidden tests +
  // all hidden phases + candidate edits (<= 550 KB across <= 50 files) + EOF trailer stay
  // strictly below Kubernetes' 1 MiB ConfigMap limit.
  const packageTarBytes = estimateExerciseArchiveBytes({
    starterFiles,
    visibleTests,
    hiddenTests,
    hiddenPhases,
  });
  if (packageTarBytes > MAX_EXERCISE_PACKAGE_TAR_BYTES) {
    throw new Error(
      `Exercise package archive size (${Math.ceil(packageTarBytes / 1024)} KiB estimated) exceeds ${MAX_EXERCISE_PACKAGE_TAR_BYTES / 1024} KiB Kubernetes sandbox budget`
    );
  }

  return {
    slug: parsed.slug,
    title: parsed.title,
    descriptionMd: parsed.descriptionMd,
    assistantContext: parsed.assistantContext,
    language: parsed.language,
    difficulty: parsed.difficulty,
    defaultDurationMin: parsed.defaultDurationMin,
    starterFiles,
    visibleTests,
    hiddenTests,
    hiddenPhases,
    rubric: parsed.rubric,
    defaultCodingModelId: parsed.defaultCodingModelId ?? null,
    defaultSystemPrompt: parsed.defaultSystemPrompt,
    defaultMaxAiTurns: parsed.defaultMaxAiTurns,
    defaultMaxAiTokens: parsed.defaultMaxAiTokens,
    tags: parsed.tags ?? [],
    ...(parsed.interviewerGuideMd ? { interviewerGuideMd: parsed.interviewerGuideMd } : {}),
    ...(referenceSolution ? { referenceSolution } : {}),
  };
}

/**
 * Produces a canonical JSON string of the persisted DB fields of an exercise
 * so CLI sync can detect true content changes and avoid spurious version bumps.
 */
export function canonicalizeExerciseForHash(ex: {
  slug: string;
  title: string;
  descriptionMd: string;
  assistantContext: string;
  language: string;
  difficulty: string;
  defaultDurationMin: number;
  starterFiles: CodeFile[];
  visibleTests: CodeFile[];
  hiddenTests: CodeFile[];
  hiddenPhases: HiddenPhase[];
  rubric: RubricDimension[];
  defaultSystemPrompt: string;
  defaultMaxAiTurns: number;
  defaultMaxAiTokens: number;
}): string {
  const sortFiles = (files: CodeFile[]) =>
    [...files]
      .map((f) => ({
        path: f.path,
        content: f.content,
        readOnly: f.readOnly === undefined ? false : f.readOnly,
        ...(f.phaseId !== undefined ? { phaseId: f.phaseId } : {}),
      }))
      .sort((a, b) => a.path.localeCompare(b.path));

  const canonical = {
    slug: ex.slug,
    title: ex.title,
    descriptionMd: ex.descriptionMd,
    assistantContext: ex.assistantContext || "",
    language: ex.language,
    difficulty: ex.difficulty,
    defaultDurationMin: ex.defaultDurationMin,
    starterFiles: sortFiles(ex.starterFiles),
    visibleTests: sortFiles(ex.visibleTests),
    hiddenTests: sortFiles(ex.hiddenTests),
    hiddenPhases: [...ex.hiddenPhases]
      .map((ph) => ({
        id: ph.id,
        title: ph.title,
        files: sortFiles(ph.files),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    rubric: ex.rubric.map((d) => ({
      key: d.key,
      name: d.name,
      description: d.description,
      weight: d.weight,
      ...(d.phaseId !== undefined ? { phaseId: d.phaseId } : {}),
      anchors:
        d.anchors && typeof d.anchors === "object" && !Array.isArray(d.anchors)
          ? {
              "1": d.anchors["1"],
              "2": d.anchors["2"],
              "3": d.anchors["3"],
              "4": d.anchors["4"],
            }
          : d.anchors,
    })),
    defaultSystemPrompt: ex.defaultSystemPrompt,
    defaultMaxAiTurns: ex.defaultMaxAiTurns,
    defaultMaxAiTokens: ex.defaultMaxAiTokens,
  };
  return JSON.stringify(canonical);
}

/**
 * Helper to apply optional weight overrides or extra phase dimensions onto a reusable rubric template.
 */
export function resolveRubricFromTemplate(
  template: RubricTemplate,
  options?: {
    weightOverrides?: Record<string, number>;
    removeKeys?: string[];
    addDimensions?: RubricDimension[];
  }
): RubricDimension[] {
  const validKeys = new Set(template.dimensions.map((d) => d.key));
  const overrides = options?.weightOverrides ?? {};
  for (const key of Object.keys(overrides)) {
    if (!validKeys.has(key)) {
      throw new Error(`Unknown rubricRef weightOverrides key "${key}" for template "${template.id}"`);
    }
  }
  const removed = new Set(options?.removeKeys ?? []);
  for (const key of removed) {
    if (!validKeys.has(key)) {
      throw new Error(`Unknown rubricRef removeKeys entry "${key}" for template "${template.id}"`);
    }
  }
  const baseDims = template.dimensions
    .filter((d) => !removed.has(d.key))
    .map((d) => ({
      ...d,
      weight: overrides[d.key] !== undefined ? overrides[d.key] : d.weight,
    }));
  const extraDims = (options?.addDimensions ?? []).map((d) => StrictRubricDimensionSchema.parse(d));
  return StrictRubricSchema.parse([...baseDims, ...extraDims]);
}
