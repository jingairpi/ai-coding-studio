import fs from "node:fs/promises";
import path from "node:path";
import { RubricTemplateSchema, type RubricTemplate } from "@ais/shared";

export function serializeProblem(p: {
  id: string;
  slug: string;
  title: string;
  descriptionMd: string;
  assistantContext: string;
  language: string;
  difficulty: string;
  defaultDurationMin: number;
  version: number;
  starterFilesJson: string;
  visibleTestsJson: string;
  hiddenTestsJson: string;
  hiddenPhasesJson: string;
  rubricJson: string;
  defaultCodingModelId: string | null;
  defaultSystemPrompt: string;
  defaultMaxAiTurns: number;
  defaultMaxAiTokens: number;
  createdAt: Date;
  updatedAt: Date;
  _count?: { sessions: number };
}) {
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    descriptionMd: p.descriptionMd,
    assistantContext: p.assistantContext,
    language: p.language,
    difficulty: p.difficulty,
    defaultDurationMin: p.defaultDurationMin,
    version: p.version,
    starterFiles: JSON.parse(p.starterFilesJson),
    visibleTests: JSON.parse(p.visibleTestsJson),
    hiddenTests: JSON.parse(p.hiddenTestsJson),
    hiddenPhases: JSON.parse(p.hiddenPhasesJson || "[]"),
    rubric: JSON.parse(p.rubricJson),
    defaultCodingModelId: p.defaultCodingModelId,
    defaultSystemPrompt: p.defaultSystemPrompt,
    defaultMaxAiTurns: p.defaultMaxAiTurns,
    defaultMaxAiTokens: p.defaultMaxAiTokens,
    sessionCount: p._count?.sessions ?? 0,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export async function loadStandardRubricTemplates(): Promise<RubricTemplate[]> {
  const candidates = [
    path.resolve(process.cwd(), "exercises/_rubrics"),
    path.resolve(process.cwd(), "../../exercises/_rubrics"),
  ];

  let rubricsDir: string | null = null;
  for (const dir of candidates) {
    try {
      await fs.access(dir);
      rubricsDir = dir;
      break;
    } catch {
      // try next
    }
  }

  if (!rubricsDir) return [];
  const entries = await fs.readdir(rubricsDir, { withFileTypes: true });
  const templates: RubricTemplate[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const raw = JSON.parse(await fs.readFile(path.join(rubricsDir, entry.name), "utf8"));
    templates.push(RubricTemplateSchema.parse(raw));
  }
  return templates;
}
