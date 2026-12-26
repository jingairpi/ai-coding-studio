/**
 * Pure-Node (zero tsx/bundler dependency) standardized exercise & rubric loader.
 * Enforces the exact same schema & invariant rules as packages/shared/src/exercise-package.ts.
 * Used by:
 *   - scripts/sync-exercises.mjs (runs in dev, CI, and production containers)
 *   - scripts/validate-exercises.ts (runs schema + sandbox verification)
 *   - apps/web/prisma/seed.ts (seeds sample exercises from exercises/ without duplication)
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_SYSTEM_PROMPT =
  "You are an AI pair-programming assistant in a technical coding interview. Help the candidate reason through invariants, edge cases, and trade-offs concisely.";

const RESERVED_FILENAMES = new Set([
  "_ais_runner.py",
  "_ais_runner.mjs",
  "_ais_runner.js",
  "_ais_runner.go",
]);
const RESERVED_TOP_SEGMENTS = new Set([".tmp", ".gocache", ".gopath"]);

export function sanitizeWorkspacePath(rawPath) {
  const trimmed = String(rawPath || "").trim().replace(/\\/g, "/");
  if (!trimmed) {
    throw new Error("File path cannot be empty");
  }
  if (trimmed.includes("\0") || /[\x00-\x1f]/.test(trimmed)) {
    throw new Error("File path contains invalid control characters");
  }
  if (trimmed.includes("::")) {
    throw new Error(`File path cannot contain reserved delimiter "::": ${rawPath}`);
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Absolute file paths are not allowed: ${rawPath}`);
  }
  const segments = trimmed.split("/");
  const cleanSegments = [];
  for (const seg of segments) {
    if (!seg || seg === ".") {
      throw new Error(`Invalid path segment in: ${rawPath}`);
    }
    if (seg === "..") {
      throw new Error(`Path traversal is not allowed: ${rawPath}`);
    }
    cleanSegments.push(seg);
  }
  const normalized = cleanSegments.join("/");
  if (RESERVED_TOP_SEGMENTS.has(cleanSegments[0])) {
    throw new Error(`Reserved sandbox path is not allowed: ${normalized}`);
  }
  if (RESERVED_FILENAMES.has(cleanSegments[cleanSegments.length - 1])) {
    throw new Error(`Reserved runner filename is not allowed: ${normalized}`);
  }
  if (normalized.length > 200) {
    throw new Error("File path exceeds maximum length");
  }
  return normalized;
}

async function readFilesRecursive(dir, { optional = false } = {}, rootDir = dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (optional && err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const out = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await readFilesRecursive(full, { optional: false }, rootDir)));
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      const content = await fs.readFile(full, "utf8");
      out.push({ rel, content });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function validateRubricDimensions(dims, label = "rubric") {
  if (!Array.isArray(dims) || dims.length === 0) {
    throw new Error(`${label}: must contain at least one rubric dimension`);
  }
  const keys = new Set();
  let sum = 0;
  let hasBase = false;
  for (const d of dims) {
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      throw new Error(`${label}: invalid dimension entry`);
    }
    if (typeof d.key !== "string" || !/^[a-z0-9_]+$/.test(d.key) || d.key.length < 1 || d.key.length > 64) {
      throw new Error(`${label}: invalid dimension key "${d.key}"`);
    }
    if (keys.has(d.key)) {
      throw new Error(`${label}: duplicate dimension key "${d.key}"`);
    }
    keys.add(d.key);
    if (typeof d.name !== "string" || !d.name.trim() || d.name.length > 120) {
      throw new Error(`${label}: dimension "${d.key}" invalid name`);
    }
    if (typeof d.description !== "string" || !d.description.trim() || d.description.length > 500) {
      throw new Error(`${label}: dimension "${d.key}" invalid description`);
    }
    if (typeof d.weight !== "number" || !Number.isFinite(d.weight) || d.weight <= 0 || d.weight > 100) {
      throw new Error(`${label}: dimension "${d.key}" has invalid weight ${d.weight}`);
    }
    if (d.phaseId !== undefined) {
      if (typeof d.phaseId !== "string" || d.phaseId.length < 1 || d.phaseId.length > 64) {
        throw new Error(`${label}: dimension "${d.key}" has invalid phaseId "${d.phaseId}"`);
      }
    }
    sum += d.weight;
    if (d.phaseId === undefined) hasBase = true;
    if (!d.anchors || typeof d.anchors !== "object" || Array.isArray(d.anchors)) {
      throw new Error(`${label}: dimension "${d.key}" anchors must be a plain object`);
    }
    for (const lvl of ["1", "2", "3", "4"]) {
      if (typeof d.anchors[lvl] !== "string" || !d.anchors[lvl].trim()) {
        throw new Error(`${label}: dimension "${d.key}" missing anchor "${lvl}"`);
      }
    }
  }
  if (Math.abs(sum - 100) >= 0.01) {
    throw new Error(`${label}: dimension weights must sum to 100 (got ${sum})`);
  }
  if (!hasBase) {
    throw new Error(`${label}: must include at least one base dimension without phaseId`);
  }
  return dims;
}

export async function loadRubricTemplates(exercisesDir) {
  const rubricsDir = path.join(exercisesDir, "_rubrics");
  const templates = new Map();
  let entries;
  try {
    entries = await fs.readdir(rubricsDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return templates;
    throw err;
  }

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const fullPath = path.join(rubricsDir, entry.name);
    const parsed = JSON.parse(await fs.readFile(fullPath, "utf8"));
    if (typeof parsed.id !== "string" || !/^[a-z0-9-]+$/.test(parsed.id) || parsed.id.length < 2 || parsed.id.length > 80) {
      throw new Error(`Invalid rubric template id in ${fullPath}`);
    }
    if (typeof parsed.name !== "string" || parsed.name.length < 2 || parsed.name.length > 120) {
      throw new Error(`Invalid rubric template name in ${fullPath}`);
    }
    if (typeof parsed.description !== "string" || parsed.description.length < 4 || parsed.description.length > 500) {
      throw new Error(`Invalid rubric template description in ${fullPath}`);
    }
    if (templates.has(parsed.id)) {
      throw new Error(`Duplicate rubric template id "${parsed.id}" in ${fullPath}`);
    }
    validateRubricDimensions(parsed.dimensions, `rubric template "${parsed.id}"`);
    templates.set(parsed.id, parsed);
  }
  return templates;
}

async function resolveRubric(manifest, folder, templates) {
  const rubricPath = path.join(folder, "rubric.json");
  let hasLocalRubric = false;
  try {
    await fs.access(rubricPath);
    hasLocalRubric = true;
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }

  if (manifest.rubricRef && hasLocalRubric) {
    throw new Error(`Exercise "${manifest.slug}" specifies both rubricRef and rubric.json; choose one.`);
  }

  if (manifest.rubricRef) {
    const refObj =
      typeof manifest.rubricRef === "string"
        ? { templateId: manifest.rubricRef }
        : manifest.rubricRef;
    const template = templates.get(refObj.templateId);
    if (!template) {
      throw new Error(
        `Exercise "${manifest.slug}" references unknown rubric template "${refObj.templateId}". Available: ${Array.from(templates.keys()).join(", ")}`
      );
    }
    const validKeys = new Set(template.dimensions.map((d) => d.key));
    const weightOverrides = refObj.weightOverrides || {};
    for (const k of Object.keys(weightOverrides)) {
      if (!validKeys.has(k)) {
        throw new Error(
          `Exercise "${manifest.slug}": unknown rubricRef weightOverrides key "${k}" for template "${template.id}"`
        );
      }
    }
    const removed = new Set(refObj.removeKeys || []);
    for (const k of removed) {
      if (!validKeys.has(k)) {
        throw new Error(
          `Exercise "${manifest.slug}": unknown rubricRef removeKeys entry "${k}" for template "${template.id}"`
        );
      }
    }
    const baseDims = template.dimensions
      .filter((d) => !removed.has(d.key))
      .map((d) => ({
        ...d,
        weight: weightOverrides[d.key] !== undefined ? weightOverrides[d.key] : d.weight,
      }));
    const addDims = Array.isArray(refObj.addDimensions) ? refObj.addDimensions : [];
    return validateRubricDimensions([...baseDims, ...addDims], `exercise "${manifest.slug}" rubric`);
  }

  const raw = await fs.readFile(rubricPath, "utf8");
  return validateRubricDimensions(JSON.parse(raw), `exercise "${manifest.slug}" rubric`);
}

function assertUniquePaths(files, label) {
  const seen = new Set();
  for (const f of files) {
    if (seen.has(f.path)) {
      throw new Error(`Duplicate path "${f.path}" in ${label}`);
    }
    seen.add(f.path);
  }
}

function assertNoPathHierarchyCollisions(allPaths, slug) {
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
        `Exercise "${slug}": file path hierarchy collision between "${a}" and "${b}"`
      );
    }
  }
}

export function validateNormalizedExercise(ex) {
  if (!ex || typeof ex !== "object" || Array.isArray(ex)) {
    throw new Error("Exercise must be an object");
  }
  if (typeof ex.slug !== "string" || !/^[a-z0-9-]+$/.test(ex.slug) || ex.slug.length < 2 || ex.slug.length > 80) {
    throw new Error(`Invalid exercise slug "${ex.slug}"`);
  }
  if (typeof ex.title !== "string" || ex.title.length < 3 || ex.title.length > 160) {
    throw new Error(`Invalid title length in exercise "${ex.slug}" (must be 3..160 chars)`);
  }
  if (typeof ex.descriptionMd !== "string" || ex.descriptionMd.length < 10) {
    throw new Error(`descriptionMd too short in exercise "${ex.slug}"`);
  }
  if (typeof ex.assistantContext !== "string" || ex.assistantContext.length > 12000) {
    throw new Error(`assistantContext exceeds 12000 chars in exercise "${ex.slug}"`);
  }
  if (!["python", "typescript", "go"].includes(ex.language)) {
    throw new Error(`Unsupported language "${ex.language}" in exercise "${ex.slug}"`);
  }
  if (!["EASY", "MEDIUM", "HARD"].includes(ex.difficulty)) {
    throw new Error(`Unsupported difficulty "${ex.difficulty}" in exercise "${ex.slug}"`);
  }
  if (!Number.isInteger(ex.defaultDurationMin) || ex.defaultDurationMin < 5 || ex.defaultDurationMin > 180) {
    throw new Error(`Invalid defaultDurationMin (${ex.defaultDurationMin}) in exercise "${ex.slug}" (must be 5..180)`);
  }
  if (!Number.isInteger(ex.defaultMaxAiTurns) || ex.defaultMaxAiTurns < 1 || ex.defaultMaxAiTurns > 200) {
    throw new Error(`Invalid defaultMaxAiTurns (${ex.defaultMaxAiTurns}) in exercise "${ex.slug}" (must be 1..200)`);
  }
  if (!Number.isInteger(ex.defaultMaxAiTokens) || ex.defaultMaxAiTokens < 1000 || ex.defaultMaxAiTokens > 500000) {
    throw new Error(`Invalid defaultMaxAiTokens (${ex.defaultMaxAiTokens}) in exercise "${ex.slug}" (must be 1000..500000)`);
  }
  if (typeof ex.defaultSystemPrompt !== "string" || ex.defaultSystemPrompt.length < 10) {
    throw new Error(`defaultSystemPrompt too short in exercise "${ex.slug}"`);
  }
  if (!Array.isArray(ex.starterFiles) || ex.starterFiles.length === 0) {
    throw new Error(`Exercise "${ex.slug}" must have starterFiles`);
  }
  if (!ex.starterFiles.some((f) => !f.readOnly)) {
    throw new Error(`Exercise "${ex.slug}" must have at least one editable starter file`);
  }
  if (!Array.isArray(ex.visibleTests) || ex.visibleTests.length === 0) {
    throw new Error(`Exercise "${ex.slug}" must have at least one visible test file`);
  }
  if (!Array.isArray(ex.hiddenTests)) {
    throw new Error(`Exercise "${ex.slug}" hiddenTests must be an array`);
  }
  if (!Array.isArray(ex.hiddenPhases)) {
    throw new Error(`Exercise "${ex.slug}" hiddenPhases must be an array`);
  }

  if (ex.tags !== undefined) {
    if (!Array.isArray(ex.tags) || ex.tags.length > 12) {
      throw new Error(`Invalid tags in exercise "${ex.slug}" (must be array of <= 12 items)`);
    }
    for (const tag of ex.tags) {
      if (typeof tag !== "string" || tag.length < 1 || tag.length > 40) {
        throw new Error(`Invalid tag "${tag}" in exercise "${ex.slug}" (must be 1..40 chars)`);
      }
    }
  }
  if (ex.interviewerGuideMd !== undefined) {
    if (typeof ex.interviewerGuideMd !== "string" || ex.interviewerGuideMd.length > 40000) {
      throw new Error(`interviewerGuideMd exceeds 40000 chars in exercise "${ex.slug}"`);
    }
  }

  const validateFileEntries = (files, groupLabel) => {
    for (const f of files) {
      if (!f || typeof f !== "object" || Array.isArray(f)) {
        throw new Error(`Invalid file entry in ${groupLabel}`);
      }
      if (typeof f.path !== "string") {
        throw new Error(`Invalid file path in ${groupLabel}`);
      }
      sanitizeWorkspacePath(f.path);
      if (typeof f.content !== "string") {
        throw new Error(`Invalid file content for "${f.path}" in ${groupLabel}`);
      }
      if (f.readOnly !== undefined && typeof f.readOnly !== "boolean") {
        throw new Error(`Invalid readOnly flag for "${f.path}" in ${groupLabel} (must be boolean)`);
      }
      if (f.phaseId !== undefined) {
        if (typeof f.phaseId !== "string" || f.phaseId.length < 1 || f.phaseId.length > 64) {
          throw new Error(`Invalid phaseId "${f.phaseId}" on file "${f.path}" in ${groupLabel}`);
        }
      }
    }
  };
  validateFileEntries(ex.starterFiles, `${ex.slug}:starterFiles`);
  validateFileEntries(ex.visibleTests, `${ex.slug}:visibleTests`);
  validateFileEntries(ex.hiddenTests, `${ex.slug}:hiddenTests`);
  if (ex.referenceSolution) {
    validateFileEntries(ex.referenceSolution, `${ex.slug}:referenceSolution`);
  }

  assertUniquePaths(ex.starterFiles, `${ex.slug}:starterFiles`);
  assertUniquePaths(ex.visibleTests, `${ex.slug}:visibleTests`);
  assertUniquePaths(ex.hiddenTests, `${ex.slug}:hiddenTests`);
  if (ex.referenceSolution) {
    assertUniquePaths(ex.referenceSolution, `${ex.slug}:referenceSolution`);
  }

  const phaseIds = new Set();
  for (const ph of ex.hiddenPhases) {
    if (typeof ph.id !== "string" || ph.id.length < 1 || ph.id.length > 64) {
      throw new Error(`Invalid hiddenPhase id "${ph.id}" in exercise "${ex.slug}" (must be 1..64 chars)`);
    }
    if (typeof ph.title !== "string" || ph.title.length < 1 || ph.title.length > 160) {
      throw new Error(`Invalid hiddenPhase title for "${ph.id}" in exercise "${ex.slug}" (must be 1..160 chars)`);
    }
    if (!Array.isArray(ph.files) || ph.files.length === 0) {
      throw new Error(`hiddenPhase "${ph.id}" in exercise "${ex.slug}" must include at least one file`);
    }
    if (phaseIds.has(ph.id)) {
      throw new Error(`Duplicate hiddenPhase id "${ph.id}" in exercise "${ex.slug}"`);
    }
    phaseIds.add(ph.id);
    validateFileEntries(ph.files, `${ex.slug}:hiddenPhases[${ph.id}]`);
    assertUniquePaths(ph.files, `${ex.slug}:hiddenPhases[${ph.id}]`);
  }

  for (const ht of ex.hiddenTests) {
    if (ht.phaseId !== undefined && !phaseIds.has(ht.phaseId)) {
      throw new Error(
        `Exercise "${ex.slug}": hidden test "${ht.path}" references unknown phaseId "${ht.phaseId}"`
      );
    }
  }
  validateRubricDimensions(ex.rubric, `${ex.slug}:rubric`);
  for (const dim of ex.rubric) {
    if (dim.phaseId !== undefined && !phaseIds.has(dim.phaseId)) {
      throw new Error(
        `Exercise "${ex.slug}": rubric dimension "${dim.key}" references unknown phaseId "${dim.phaseId}"`
      );
    }
  }

  const visiblePaths = new Set(ex.visibleTests.map((t) => t.path));
  for (const ht of ex.hiddenTests) {
    if (visiblePaths.has(ht.path)) {
      throw new Error(
        `Exercise "${ex.slug}": hidden test "${ht.path}" collides with visible test path`
      );
    }
  }
  const officialTestPaths = new Set([
    ...ex.visibleTests.map((t) => t.path),
    ...ex.hiddenTests.map((t) => t.path),
  ]);
  const readOnlyStarterPaths = new Set(ex.starterFiles.filter((f) => f.readOnly).map((f) => f.path));
  const editableStarterPaths = new Set(ex.starterFiles.filter((f) => !f.readOnly).map((f) => f.path));
  for (const sf of ex.starterFiles) {
    if (officialTestPaths.has(sf.path)) {
      throw new Error(
        `Exercise "${ex.slug}": starter file "${sf.path}" collides with an official test file`
      );
    }
  }
  const seenPhaseFileModes = new Map();
  for (const ph of ex.hiddenPhases) {
    for (const pf of ph.files) {
      if (officialTestPaths.has(pf.path)) {
        throw new Error(
          `Exercise "${ex.slug}": hiddenPhase "${ph.id}" file "${pf.path}" collides with an official test file`
        );
      }
      if (readOnlyStarterPaths.has(pf.path) && !pf.readOnly) {
        throw new Error(
          `Exercise "${ex.slug}": hiddenPhase "${ph.id}" file "${pf.path}" cannot turn a read-only starter file editable`
        );
      }
      if (editableStarterPaths.has(pf.path) && pf.readOnly) {
        throw new Error(
          `Exercise "${ex.slug}": hiddenPhase "${ph.id}" file "${pf.path}" cannot turn editable starter file read-only`
        );
      }
      const prevPhase = seenPhaseFileModes.get(pf.path);
      if (prevPhase && prevPhase.readOnly !== Boolean(pf.readOnly)) {
        throw new Error(
          `Exercise "${ex.slug}": hiddenPhase "${ph.id}" file "${pf.path}" conflicts with hiddenPhases[${prevPhase.phaseId}] readOnly setting`
        );
      }
      if (!prevPhase) {
        seenPhaseFileModes.set(pf.path, { phaseId: ph.id, readOnly: Boolean(pf.readOnly) });
      }
    }
  }

  assertNoPathHierarchyCollisions(
    [
      ...ex.starterFiles.map((f) => f.path),
      ...ex.visibleTests.map((t) => t.path),
      ...ex.hiddenTests.map((t) => t.path),
      ...ex.hiddenPhases.flatMap((ph) => ph.files.map((f) => f.path)),
      ...(ex.referenceSolution ? ex.referenceSolution.map((f) => f.path) : []),
    ],
    ex.slug
  );

  if (ex.language === "go" && !ex.starterFiles.some((f) => f.path === "go.mod")) {
    throw new Error(`Go exercise "${ex.slug}" must include go.mod in starter/`);
  }

  // Enforce the exact same 256 KiB total sandbox archive budget as packages/shared/src/exercise-package.ts
  // (exact UTF-8 PAX block rounding incl. short non-ASCII paths + 512 B editable rounding growth + runner).
  const MAX_EXERCISE_PACKAGE_TAR_BYTES = 262_144;
  const estimateTarEntryBytes = (pathStr, contentBytes) => {
    const pathBytes = Buffer.byteLength(pathStr, "utf8");
    const needsPax = pathBytes > 99 || /[^\x20-\x7e]/.test(pathStr);
    const paxBlocks = needsPax ? 512 + Math.ceil((pathBytes + 16) / 512) * 512 : 0;
    return paxBlocks + 512 + Math.ceil(contentBytes / 512) * 512;
  };
  const officialEditableFiles = [
    ...ex.starterFiles.filter((f) => !f.readOnly),
    ...ex.hiddenPhases.flatMap((ph) => ph.files.filter((f) => !f.readOnly)),
  ];
  const officialReadOnlyFiles = [
    ...ex.starterFiles.filter((f) => f.readOnly),
    ...ex.hiddenPhases.flatMap((ph) => ph.files.filter((f) => f.readOnly)),
    ...ex.visibleTests,
    ...ex.hiddenTests,
  ];
  const filesTarBytes =
    officialEditableFiles.reduce(
      (sum, f) => sum + estimateTarEntryBytes(f.path, Buffer.byteLength(f.content, "utf8")) + 512,
      0
    ) +
    officialReadOnlyFiles.reduce(
      (sum, f) => sum + estimateTarEntryBytes(f.path, Buffer.byteLength(f.content, "utf8")),
      0
    );
  const embeddedTestPathsBytes = [...ex.visibleTests, ...ex.hiddenTests].reduce(
    (sum, t) => sum + Buffer.byteLength(JSON.stringify(t.path), "utf8") + 2,
    16
  );
  const packageTarBytes =
    filesTarBytes + estimateTarEntryBytes("_ais_runner.mjs", 12_288 + embeddedTestPathsBytes);
  if (packageTarBytes > MAX_EXERCISE_PACKAGE_TAR_BYTES) {
    throw new Error(
      `Exercise "${ex.slug}" archive size (${Math.ceil(packageTarBytes / 1024)} KiB estimated) exceeds ${MAX_EXERCISE_PACKAGE_TAR_BYTES / 1024} KiB Kubernetes sandbox budget`
    );
  }

  validateRubricDimensions(ex.rubric, `${ex.slug}:rubric`);
  return ex;
}

export function canonicalizeExerciseForHash(ex) {
  const sortFiles = (files) =>
    [...(files || [])]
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
    hiddenPhases: [...(ex.hiddenPhases || [])]
      .map((ph) => ({
        id: ph.id,
        title: ph.title,
        files: sortFiles(ph.files),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    rubric: (ex.rubric || []).map((d) => ({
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

export function computeExerciseHash(ex) {
  return crypto.createHash("sha256").update(canonicalizeExerciseForHash(ex)).digest("hex");
}

function mapTestPath(rel, language, testPathPrefix) {
  if (typeof testPathPrefix === "string") {
    return sanitizeWorkspacePath(testPathPrefix ? `${testPathPrefix}/${rel}` : rel);
  }
  if (language === "go") {
    return sanitizeWorkspacePath(rel);
  }
  return sanitizeWorkspacePath(rel.startsWith("tests/") ? rel : `tests/${rel}`);
}

export async function loadExerciseFromFolder(folder, templates) {
  const manifestPath = path.join(folder, "exercise.json");
  const descriptionPath = path.join(folder, "description.md");

  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const descriptionMd = await fs.readFile(descriptionPath, "utf8");
  const rubric = await resolveRubric(manifest, folder, templates);

  const readOnlyList = Array.isArray(manifest.readOnlyFiles) ? manifest.readOnlyFiles : ["README.md"];
  const readOnlySet = new Set(readOnlyList.map((p) => sanitizeWorkspacePath(p)));
  const starterRaw = await readFilesRecursive(path.join(folder, "starter"), { optional: false });
  const hasStarterReadme = starterRaw.some((f) => sanitizeWorkspacePath(f.rel) === "README.md");

  const starterFiles = [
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

  // Validate every configured readOnlyFiles entry exists in starterFiles
  const starterPathSet = new Set(starterFiles.map((f) => f.path));
  for (const roPath of readOnlySet) {
    if (!starterPathSet.has(roPath)) {
      throw new Error(
        `Exercise "${manifest.slug}": readOnlyFiles entry "${roPath}" does not exist in starter files`
      );
    }
  }

  const visibleRaw = await readFilesRecursive(path.join(folder, "tests/visible"), { optional: false });
  const visibleTests = visibleRaw.map((f) => ({
    path: mapTestPath(f.rel, manifest.language, manifest.testPathPrefix),
    content: f.content,
    readOnly: true,
  }));

  const hiddenRaw = await readFilesRecursive(path.join(folder, "tests/hidden"), { optional: true });
  const hiddenTestPhases = manifest.hiddenTestPhases || {};
  const matchedHiddenPhaseKeys = new Set();
  const hiddenTests = hiddenRaw.map((f) => {
    const mappedPath = mapTestPath(f.rel, manifest.language, manifest.testPathPrefix);
    let hasPhaseMapping = false;
    let phaseId;
    if (Object.prototype.hasOwnProperty.call(hiddenTestPhases, f.rel)) {
      hasPhaseMapping = true;
      phaseId = hiddenTestPhases[f.rel];
      matchedHiddenPhaseKeys.add(f.rel);
    } else if (Object.prototype.hasOwnProperty.call(hiddenTestPhases, mappedPath)) {
      hasPhaseMapping = true;
      phaseId = hiddenTestPhases[mappedPath];
      matchedHiddenPhaseKeys.add(mappedPath);
    }
    return {
      path: mappedPath,
      content: f.content,
      readOnly: true,
      ...(hasPhaseMapping ? { phaseId } : {}),
    };
  });

  for (const key of Object.keys(hiddenTestPhases)) {
    if (!matchedHiddenPhaseKeys.has(key)) {
      throw new Error(
        `Exercise "${manifest.slug}": hiddenTestPhases key "${key}" does not match any file in tests/hidden/`
      );
    }
  }

  const hiddenPhases = [];
  for (const ph of manifest.hiddenPhases || []) {
    const files = [];
    for (const fileEntry of ph.files || []) {
      const relSource = typeof fileEntry === "string" ? fileEntry : fileEntry.source;
      const targetPath = typeof fileEntry === "string" ? fileEntry : fileEntry.path || fileEntry.source;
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

  let interviewerGuideMd;
  try {
    interviewerGuideMd = await fs.readFile(path.join(folder, "interviewer-guide.md"), "utf8");
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }

  const refRaw = await readFilesRecursive(path.join(folder, "reference-solution"), { optional: true });
  const referenceSolution =
    refRaw.length > 0
      ? refRaw.map((f) => ({
          path: sanitizeWorkspacePath(f.rel),
          content: f.content,
          readOnly: false,
        }))
      : undefined;

  return validateNormalizedExercise({
    slug: manifest.slug,
    title: manifest.title,
    descriptionMd,
    assistantContext: manifest.assistantContext || "",
    language: manifest.language,
    difficulty: manifest.difficulty || "MEDIUM",
    defaultDurationMin: manifest.defaultDurationMin ?? 45,
    starterFiles,
    visibleTests,
    hiddenTests,
    hiddenPhases,
    rubric,
    defaultSystemPrompt: manifest.defaultSystemPrompt || DEFAULT_SYSTEM_PROMPT,
    defaultMaxAiTurns: manifest.defaultMaxAiTurns ?? 20,
    defaultMaxAiTokens: manifest.defaultMaxAiTokens ?? 45000,
    tags: Array.isArray(manifest.tags) ? manifest.tags : [],
    ...(interviewerGuideMd ? { interviewerGuideMd } : {}),
    ...(referenceSolution ? { referenceSolution } : {}),
  });
}

export async function loadAllExercises(exercisesDir) {
  const templates = await loadRubricTemplates(exercisesDir);
  const entries = await fs.readdir(exercisesDir, { withFileTypes: true });
  const exercises = [];
  const seenSlugs = new Set();

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) {
      continue;
    }
    const folder = path.join(exercisesDir, entry.name);
    const manifestPath = path.join(folder, "exercise.json");
    try {
      await fs.access(manifestPath);
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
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
