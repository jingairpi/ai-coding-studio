/**
 * Single-source filesystem loader for standardized exercises/ and rubric templates.
 * All schema validation, path sanitization, rubric resolution, and canonical hashing
 * are delegated directly to `@ais/shared` (zero duplicated validation rules).
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  canonicalizeExerciseForHash,
  ExercisePackageSchema,
  LanguageSchema,
  normalizeAndValidateExercise,
  resolveRubricFromTemplate,
  RubricTemplateSchema,
  sanitizeWorkspacePath,
  StrictRubricSchema,
  type CodeFile,
  type HiddenPhase,
  type NormalizedExercise,
  type RubricDimension,
  type RubricTemplate,
} from "@ais/shared";

const DEFAULT_SYSTEM_PROMPT =
  "You are an AI pair-programming assistant in a technical coding interview. Help the candidate reason through invariants, edge cases, and trade-offs concisely.";

export { canonicalizeExerciseForHash, sanitizeWorkspacePath };

export function computeExerciseHash(
  ex: Parameters<typeof canonicalizeExerciseForHash>[0]
): string {
  return crypto.createHash("sha256").update(canonicalizeExerciseForHash(ex)).digest("hex");
}

export interface PersistedProblemHashRow {
  slug: string;
  title: string;
  descriptionMd: string;
  assistantContext: string;
  language: string;
  difficulty: string;
  defaultDurationMin: number;
  starterFilesJson: string;
  visibleTestsJson: string;
  hiddenTestsJson: string;
  hiddenPhasesJson: string;
  rubricJson: string;
  defaultSystemPrompt: string;
  defaultMaxAiTurns: number;
  defaultMaxAiTokens: number;
}

/**
 * Validates a persisted DB Problem row and hashes its actual stored representation
 * (not an auto-normalized copy) so non-canonical drift is detected and repaired on sync/seed.
 */
export function hashExistingDbProblem(row: PersistedProblemHashRow): string | null {
  try {
    const existing = {
      slug: row.slug,
      title: row.title,
      descriptionMd: row.descriptionMd,
      assistantContext: row.assistantContext,
      language: row.language as NormalizedExercise["language"],
      difficulty: row.difficulty as NormalizedExercise["difficulty"],
      defaultDurationMin: row.defaultDurationMin,
      starterFiles: JSON.parse(row.starterFilesJson),
      visibleTests: JSON.parse(row.visibleTestsJson),
      hiddenTests: JSON.parse(row.hiddenTestsJson),
      hiddenPhases: JSON.parse(row.hiddenPhasesJson),
      rubric: JSON.parse(row.rubricJson),
      defaultSystemPrompt: row.defaultSystemPrompt,
      defaultMaxAiTurns: row.defaultMaxAiTurns,
      defaultMaxAiTokens: row.defaultMaxAiTokens,
    };
    normalizeAndValidateExercise(existing);
    return computeExerciseHash(existing);
  } catch {
    return null;
  }
}

async function readFilesRecursive(
  dir: string,
  options: { optional?: boolean } = {},
  rootDir: string = dir
): Promise<Array<{ rel: string; content: string }>> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err: unknown) {
    if (options.optional && (err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const out: Array<{ rel: string; content: string }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "__pycache__") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await readFilesRecursive(full, { optional: false }, rootDir)));
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      const content = await fs.readFile(full, "utf8");
      out.push({ rel, content });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export async function loadRubricTemplates(
  exercisesDir: string
): Promise<Map<string, RubricTemplate>> {
  const templatesDir = path.join(exercisesDir, "_rubrics");
  const templates = new Map<string, RubricTemplate>();
  let entries;
  try {
    entries = await fs.readdir(templatesDir, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return templates;
    throw err;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const fullPath = path.join(templatesDir, entry.name);
    const parsed = RubricTemplateSchema.parse(JSON.parse(await fs.readFile(fullPath, "utf8")));
    if (templates.has(parsed.id)) {
      throw new Error(`Duplicate rubric template id "${parsed.id}" in ${fullPath}`);
    }
    templates.set(parsed.id, parsed);
  }
  return templates;
}

async function resolveRubric(
  manifest: Record<string, unknown>,
  folder: string,
  templates: Map<string, RubricTemplate>
): Promise<RubricDimension[]> {
  const rubricPath = path.join(folder, "rubric.json");
  let hasLocalRubric = false;
  try {
    await fs.access(rubricPath);
    hasLocalRubric = true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  const slug = String(manifest.slug ?? folder);
  if (manifest.rubricRef && hasLocalRubric) {
    throw new Error(`Exercise "${slug}" specifies both rubricRef and rubric.json; choose one.`);
  }

  if (manifest.rubricRef) {
    const refObj =
      typeof manifest.rubricRef === "string"
        ? { templateId: manifest.rubricRef }
        : (manifest.rubricRef as {
            templateId: string;
            weightOverrides?: Record<string, number>;
            removeKeys?: string[];
            addDimensions?: RubricDimension[];
          });
    const template = templates.get(refObj.templateId);
    if (!template) {
      throw new Error(
        `Exercise "${slug}" references unknown rubric template "${refObj.templateId}". Available: ${Array.from(templates.keys()).join(", ")}`
      );
    }
    return resolveRubricFromTemplate(template, {
      weightOverrides: refObj.weightOverrides,
      removeKeys: refObj.removeKeys,
      addDimensions: refObj.addDimensions,
    });
  }

  const raw = await fs.readFile(rubricPath, "utf8");
  return StrictRubricSchema.parse(JSON.parse(raw));
}

function mapTestPath(rel: string, language: string, testPathPrefix?: unknown): string {
  if (typeof testPathPrefix === "string") {
    return sanitizeWorkspacePath(testPathPrefix ? `${testPathPrefix}/${rel}` : rel);
  }
  if (language === "go") {
    return sanitizeWorkspacePath(rel);
  }
  return sanitizeWorkspacePath(rel.startsWith("tests/") ? rel : `tests/${rel}`);
}

export async function loadExerciseFromFolder(
  folder: string,
  templates: Map<string, RubricTemplate>
): Promise<NormalizedExercise> {
  const manifest = JSON.parse(
    await fs.readFile(path.join(folder, "exercise.json"), "utf8")
  ) as Record<string, unknown>;
  const descriptionMd = await fs.readFile(path.join(folder, "description.md"), "utf8");
  const rubric = await resolveRubric(manifest, folder, templates);

  const slug = ExercisePackageSchema.shape.slug.parse(manifest.slug);
  const language = LanguageSchema.parse(manifest.language);
  const readOnlyList = Array.isArray(manifest.readOnlyFiles)
    ? (manifest.readOnlyFiles as string[])
    : ["README.md"];
  const readOnlySet = new Set(readOnlyList.map((p) => sanitizeWorkspacePath(p)));
  const starterRaw = await readFilesRecursive(path.join(folder, "starter"), { optional: false });
  const hasStarterReadme = starterRaw.some((f) => sanitizeWorkspacePath(f.rel) === "README.md");

  const starterFiles: CodeFile[] = [
    ...(hasStarterReadme ? [] : [{ path: "README.md", content: descriptionMd, readOnly: true }]),
    ...starterRaw.map((f) => {
      const cleanPath = sanitizeWorkspacePath(f.rel);
      return {
        path: cleanPath,
        content: f.content,
        readOnly: readOnlySet.has(cleanPath),
      };
    }),
  ];

  const starterPathSet = new Set(starterFiles.map((f) => f.path));
  for (const roPath of readOnlySet) {
    if (!starterPathSet.has(roPath)) {
      throw new Error(
        `Exercise "${slug}": readOnlyFiles entry "${roPath}" does not exist in starter files`
      );
    }
  }

  const visibleRaw = await readFilesRecursive(path.join(folder, "tests/visible"), {
    optional: false,
  });
  const visibleTests: CodeFile[] = visibleRaw.map((f) => ({
    path: mapTestPath(f.rel, language, manifest.testPathPrefix),
    content: f.content,
    readOnly: true,
  }));

  const hiddenRaw = await readFilesRecursive(path.join(folder, "tests/hidden"), {
    optional: true,
  });
  const hiddenTestPhases = (manifest.hiddenTestPhases ?? {}) as Record<string, unknown>;
  const matchedHiddenPhaseKeys = new Set<string>();
  const hiddenTests: CodeFile[] = hiddenRaw.map((f) => {
    const mappedPath = mapTestPath(f.rel, language, manifest.testPathPrefix);
    let hasPhaseMapping = false;
    let phaseId: unknown;
    if (Object.prototype.hasOwnProperty.call(hiddenTestPhases, f.rel)) {
      hasPhaseMapping = true;
      phaseId = hiddenTestPhases[f.rel];
      matchedHiddenPhaseKeys.add(f.rel);
    } else if (Object.prototype.hasOwnProperty.call(hiddenTestPhases, mappedPath)) {
      hasPhaseMapping = true;
      phaseId = hiddenTestPhases[mappedPath];
      matchedHiddenPhaseKeys.add(mappedPath);
    }
    if (hasPhaseMapping && (typeof phaseId !== "string" || !phaseId.trim())) {
      throw new Error(
        `Exercise "${slug}": Invalid phaseId "${String(phaseId)}" in hiddenTestPhases`
      );
    }
    return {
      path: mappedPath,
      content: f.content,
      readOnly: true,
      ...(hasPhaseMapping ? { phaseId: phaseId as string } : {}),
    };
  });

  for (const key of Object.keys(hiddenTestPhases)) {
    if (!matchedHiddenPhaseKeys.has(key)) {
      throw new Error(
        `Exercise "${slug}": hiddenTestPhases key "${key}" does not match any file in tests/hidden/`
      );
    }
  }

  const hiddenPhases: HiddenPhase[] = [];
  for (const ph of (manifest.hiddenPhases as Array<{
    id: string;
    title: string;
    files?: Array<string | { source: string; path?: string; readOnly?: boolean }>;
  }>) || []) {
    const files: CodeFile[] = [];
    for (const fileEntry of ph.files || []) {
      const relSource = typeof fileEntry === "string" ? fileEntry : fileEntry.source;
      const targetPath =
        typeof fileEntry === "string" ? fileEntry : fileEntry.path || fileEntry.source;
      const readOnly =
        typeof fileEntry === "string"
          ? true
          : fileEntry.readOnly === undefined
            ? true
            : fileEntry.readOnly;
      const content = await fs.readFile(path.join(folder, relSource), "utf8");
      files.push({
        path: sanitizeWorkspacePath(targetPath),
        content,
        readOnly,
      });
    }
    hiddenPhases.push({ id: ph.id, title: ph.title, files });
  }

  let interviewerGuideMd: string | undefined;
  try {
    interviewerGuideMd = await fs.readFile(path.join(folder, "interviewer-guide.md"), "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  const refRaw = await readFilesRecursive(path.join(folder, "reference-solution"), {
    optional: true,
  });
  const referenceSolution: CodeFile[] | undefined =
    refRaw.length > 0
      ? refRaw.map((f) => ({
          path: sanitizeWorkspacePath(f.rel),
          content: f.content,
          readOnly: false,
        }))
      : undefined;

  return normalizeAndValidateExercise({
    slug,
    title: manifest.title as string,
    descriptionMd,
    assistantContext: (manifest.assistantContext as string) || "",
    language,
    difficulty: (manifest.difficulty as NormalizedExercise["difficulty"]) || "MEDIUM",
    defaultDurationMin: (manifest.defaultDurationMin as number) ?? 45,
    starterFiles,
    visibleTests,
    hiddenTests,
    hiddenPhases,
    rubric,
    defaultSystemPrompt: (manifest.defaultSystemPrompt as string) || DEFAULT_SYSTEM_PROMPT,
    defaultMaxAiTurns: (manifest.defaultMaxAiTurns as number) ?? 20,
    defaultMaxAiTokens: (manifest.defaultMaxAiTokens as number) ?? 45000,
    tags: Array.isArray(manifest.tags) ? (manifest.tags as string[]) : [],
    ...(interviewerGuideMd ? { interviewerGuideMd } : {}),
    ...(referenceSolution ? { referenceSolution } : {}),
  });
}

export async function loadAllExercises(exercisesDir: string): Promise<{
  templates: Map<string, RubricTemplate>;
  exercises: NormalizedExercise[];
}> {
  const templates = await loadRubricTemplates(exercisesDir);
  const entries = await fs.readdir(exercisesDir, { withFileTypes: true });
  const exercises: NormalizedExercise[] = [];
  const seenSlugs = new Set<string>();

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) {
      continue;
    }
    const folder = path.join(exercisesDir, entry.name);
    const manifestPath = path.join(folder, "exercise.json");
    try {
      await fs.access(manifestPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw err;
    }
    const ex = await loadExerciseFromFolder(folder, templates);
    if (seenSlugs.has(ex.slug)) {
      throw new Error(`Duplicate exercise slug "${ex.slug}" across folders in ${exercisesDir}`);
    }
    seenSlugs.add(ex.slug);
    exercises.push(ex);
  }

  return { templates, exercises };
}
