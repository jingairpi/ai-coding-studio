import type { CodeFile, HiddenPhase } from "./types.ts";

const RESERVED_FILENAMES = new Set([
  "_ais_runner.py",
  "_ais_runner.mjs",
  "_ais_runner.js",
  "_ais_runner.go",
]);

const RESERVED_TOP_SEGMENTS = new Set([".tmp", ".gocache", ".gopath"]);

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const TEST_FILTER_RE = /^[^\x00-\x1f\x7f;|&`]{1,1024}$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_DATA_URI_BYTES = 262_144;

/**
 * Validates and normalizes workspace file paths to prevent path traversal,
 * hidden test clobbering, and sandbox runner hijacking.
 */
export function sanitizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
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
  const cleanSegments: string[] = [];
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
  const basename = cleanSegments[cleanSegments.length - 1];
  if (RESERVED_TOP_SEGMENTS.has(cleanSegments[0])) {
    throw new Error(`Reserved sandbox path is not allowed: ${normalized}`);
  }
  if (RESERVED_FILENAMES.has(basename)) {
    throw new Error(`Reserved runner filename is not allowed: ${normalized}`);
  }
  if (normalized.length > 200) {
    throw new Error("File path exceeds maximum length");
  }
  return normalized;
}

function pathsCollideAsAncestorOrDescendant(a: string, b: string): boolean {
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Reconstructs the exact workspace baseline following runtime reveal order and
 * non-overwriting preservation semantics: starts with `starterFiles`, then applies
 * each revealed phase in `revealedPhaseIds` order, adding missing files or updating
 * files that are still `readOnly` (never overwriting an already-editable file).
 */
export function buildRevealedWorkspaceBaseline(
  starterFiles: ReadonlyArray<CodeFile>,
  hiddenPhases: ReadonlyArray<HiddenPhase> = [],
  revealedPhaseIds: ReadonlyArray<string> = []
): CodeFile[] {
  const baselineMap = new Map<string, CodeFile>();
  for (const f of starterFiles) {
    baselineMap.set(f.path, { ...f });
  }
  const phaseById = new Map(hiddenPhases.map((ph) => [ph.id, ph]));
  for (const pid of revealedPhaseIds) {
    const ph = phaseById.get(pid);
    if (!ph) continue;
    for (const f of ph.files) {
      const existing = baselineMap.get(f.path);
      if (!existing || existing.readOnly) {
        baselineMap.set(f.path, { ...f });
      }
    }
  }
  return Array.from(baselineMap.values());
}

/**
 * Returns files from unrevealed phases that remain write-protected for the candidate.
 * Any path already introduced as editable (!readOnly) in starterFiles OR in an already-revealed
 * phase remains writable even if a later unrevealed phase also references that path.
 */
export function getProtectedUnrevealedPhaseFiles(
  starterFiles: ReadonlyArray<CodeFile>,
  hiddenPhases: ReadonlyArray<HiddenPhase> = [],
  revealedPhaseIds: ReadonlySet<string> = new Set()
): CodeFile[] {
  const alreadyEditablePaths = new Set<string>([
    ...starterFiles.filter((f) => !f.readOnly).map((f) => sanitizeWorkspacePath(f.path)),
    ...hiddenPhases
      .filter((ph) => revealedPhaseIds.has(ph.id))
      .flatMap((ph) => ph.files)
      .filter((f) => !f.readOnly)
      .map((f) => sanitizeWorkspacePath(f.path)),
  ]);
  return hiddenPhases
    .filter((ph) => !revealedPhaseIds.has(ph.id))
    .flatMap((ph) => ph.files)
    .filter((f) => !alreadyEditablePaths.has(sanitizeWorkspacePath(f.path)));
}

export function assertCandidateCanWritePath(
  rawPath: string,
  starterFiles: ReadonlyArray<CodeFile>,
  hiddenTestFiles: ReadonlyArray<CodeFile>,
  unrevealedPhaseFiles: ReadonlyArray<CodeFile> = [],
  existingWorkspacePaths: ReadonlyArray<string> = []
): string {
  const normalized = sanitizeWorkspacePath(rawPath);
  const protectedSet = new Set([
    ...hiddenTestFiles.map((f) => sanitizeWorkspacePath(f.path)),
    ...unrevealedPhaseFiles.map((f) => sanitizeWorkspacePath(f.path)),
  ]);
  if (protectedSet.has(normalized)) {
    throw new Error(`Cannot write to protected path: ${normalized}`);
  }
  const matchingStarter = starterFiles.find(
    (f) => sanitizeWorkspacePath(f.path) === normalized
  );
  if (matchingStarter?.readOnly) {
    throw new Error(`Cannot write to protected path: ${normalized}`);
  }
  const allKnownPaths = [
    ...starterFiles.map((f) => sanitizeWorkspacePath(f.path)),
    ...hiddenTestFiles.map((f) => sanitizeWorkspacePath(f.path)),
    ...unrevealedPhaseFiles.map((f) => sanitizeWorkspacePath(f.path)),
    ...existingWorkspacePaths.map((p) => sanitizeWorkspacePath(p)),
  ];
  for (const existing of allKnownPaths) {
    if (pathsCollideAsAncestorOrDescendant(normalized, existing)) {
      throw new Error(`Cannot write to protected path: ${normalized}`);
    }
  }
  return normalized;
}

export function sanitizeTestNameFilter(rawFilter: string | null | undefined): string | undefined {
  if (!rawFilter) return undefined;
  if (rawFilter.length > 1024) {
    throw new Error("Test name filter exceeds maximum length");
  }
  if (!rawFilter.trim()) return undefined;
  if (!TEST_FILTER_RE.test(rawFilter) || rawFilter.includes("$(")) {
    throw new Error("Invalid test name filter characters");
  }
  return rawFilter;
}

/**
 * Formats an internal machine-stable test identifier (e.g. Python `_ais_test_0_...`,
 * Node `tests/a.test.ts::case`, Go `pkg::TestFoo`) into a concise human-readable label
 * while keeping the exact raw identifier intact for single-test reruns.
 */
export function formatDisplayTestName(rawName: string): { label: string; context?: string } {
  const qualifiedIdx = rawName.indexOf("::");
  if (qualifiedIdx > 0) {
    return {
      label: rawName.slice(qualifiedIdx + 2),
      context: rawName.slice(0, qualifiedIdx),
    };
  }
  const pyMatch = /^_ais_test_\d+_([^.]+)\.(.+)$/.exec(rawName);
  if (pyMatch) {
    const rest = pyMatch[2];
    const lastDot = rest.lastIndexOf(".");
    if (lastDot > 0) {
      return {
        label: rest.slice(lastDot + 1),
        context: rest.slice(0, lastDot),
      };
    }
    return { label: rest };
  }
  return { label: rawName };
}

export function validateHexColor(raw: string): string {
  const trimmed = raw.trim();
  if (!HEX_COLOR_RE.test(trimmed)) {
    throw new Error(`Invalid hex color: ${raw}`);
  }
  return trimmed.toLowerCase();
}

export function validateLogoUrl(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.length > MAX_LOGO_DATA_URI_BYTES) {
    throw new Error("Logo image exceeds 256 KB maximum size");
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.includes("..") || /[\x00-\x1f]/.test(trimmed)) {
      throw new Error("Invalid relative logo path");
    }
    return trimmed;
  }
  if (trimmed.startsWith("data:")) {
    if (!SAFE_DATA_IMAGE_RE.test(trimmed)) {
      throw new Error("Uploaded logo must be a valid base64 PNG, JPEG, or WebP image");
    }
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Logo URL must use http:// or https://");
    }
    return parsed.toString();
  } catch {
    throw new Error("Invalid logo URL format");
  }
}

export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}
