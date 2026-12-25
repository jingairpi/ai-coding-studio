import type { CodeFile } from "./types.ts";

const RESERVED_FILENAMES = new Set([
  "_ais_runner.py",
  "_ais_runner.mjs",
  "_ais_runner.js",
  "_ais_runner.go",
]);

/**
 * Validates and normalizes workspace file paths to prevent path traversal,
 * hidden test clobbering, and sandbox runner hijacking (Stage 3 DV-01).
 */
export function sanitizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) {
    throw new Error("File path cannot be empty");
  }
  if (trimmed.includes("\0") || /[\x00-\x1f]/.test(trimmed)) {
    throw new Error("File path contains invalid control characters");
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
  if (RESERVED_FILENAMES.has(basename)) {
    throw new Error(`Reserved runner filename is not allowed: ${normalized}`);
  }
  if (normalized.length > 200) {
    throw new Error("File path exceeds maximum length");
  }
  return normalized;
}

export function assertCandidateCanWritePath(
  rawPath: string,
  starterFiles: ReadonlyArray<CodeFile>,
  hiddenTestFiles: ReadonlyArray<CodeFile>
): string {
  const normalized = sanitizeWorkspacePath(rawPath);
  const hiddenSet = new Set(hiddenTestFiles.map((f) => sanitizeWorkspacePath(f.path)));
  if (hiddenSet.has(normalized)) {
    throw new Error(`Cannot write to protected evaluation path: ${normalized}`);
  }
  const matchingStarter = starterFiles.find(
    (f) => sanitizeWorkspacePath(f.path) === normalized
  );
  if (matchingStarter?.readOnly) {
    throw new Error(`Cannot modify read-only file: ${normalized}`);
  }
  return normalized;
}

export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}
