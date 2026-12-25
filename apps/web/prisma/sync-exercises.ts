import fs from "node:fs/promises";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  CreateProblemSchema,
  RubricSchema,
  sanitizeWorkspacePath,
  type CodeFile,
  type HiddenPhase,
} from "@ais/shared";
import { z } from "zod";

const prisma = new PrismaClient();

const ExerciseManifestSchema = z.object({
  slug: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/),
  title: z.string().min(3).max(160),
  language: z.enum(["python", "typescript", "go"]),
  difficulty: z.enum(["EASY", "MEDIUM", "HARD"]).default("MEDIUM"),
  defaultDurationMin: z.number().int().min(5).max(180).default(45),
  assistantContext: z.string().default(""),
  readOnlyFiles: z.array(z.string()).default(["README.md"]),
  defaultMaxAiTurns: z.number().int().min(1).max(200).default(20),
  defaultMaxAiTokens: z.number().int().min(1000).max(500000).default(45000),
  defaultSystemPrompt: z
    .string()
    .default(
      "You are an AI pair-programming assistant in a technical coding interview. Help the candidate reason through invariants, edge cases, and trade-offs concisely."
    ),
  hiddenPhases: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string().min(1),
        files: z.array(z.string()).min(1),
      })
    )
    .default([]),
  hiddenTestPhases: z.record(z.string(), z.string().min(1)).default({}),
});

async function readFilesRecursive(dir: string, rootDir = dir): Promise<Array<{ rel: string; content: string }>> {
  const out: Array<{ rel: string; content: string }> = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await readFilesRecursive(full, rootDir)));
      } else {
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        const content = await fs.readFile(full, "utf8");
        out.push({ rel, content });
      }
    }
  } catch {
    // directory absent
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function main() {
  const exercisesDir = path.resolve(process.cwd(), "../../exercises");
  let entries;
  try {
    entries = await fs.readdir(exercisesDir, { withFileTypes: true });
  } catch {
    console.log(`No exercises directory found at ${exercisesDir}; nothing to sync.`);
    return;
  }

  const defaultModel = await prisma.modelProfile.findFirst({
    where: { enabled: true },
    orderBy: { createdAt: "asc" },
  });

  let synced = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
    const folder = path.join(exercisesDir, entry.name);
    const manifestPath = path.join(folder, "exercise.json");
    const descriptionPath = path.join(folder, "description.md");
    const rubricPath = path.join(folder, "rubric.json");

    try {
      await fs.access(manifestPath);
    } catch {
      continue;
    }

    const manifest = ExerciseManifestSchema.parse(
      JSON.parse(await fs.readFile(manifestPath, "utf8"))
    );
    const descriptionMd = await fs.readFile(descriptionPath, "utf8");
    const rubric = RubricSchema.parse(JSON.parse(await fs.readFile(rubricPath, "utf8")));

    const readOnlySet = new Set(manifest.readOnlyFiles);
    const starterRaw = await readFilesRecursive(path.join(folder, "starter"));
    const starterFiles: CodeFile[] = [
      { path: "README.md", content: descriptionMd, readOnly: true },
      ...starterRaw.map((f) => ({
        path: sanitizeWorkspacePath(f.rel),
        content: f.content,
        readOnly: readOnlySet.has(f.rel),
      })),
    ];

    const visibleRaw = await readFilesRecursive(path.join(folder, "tests/visible"));
    const visibleTests: CodeFile[] = visibleRaw.map((f) => ({
      path: sanitizeWorkspacePath(`tests/${f.rel}`),
      content: f.content,
      readOnly: true,
    }));

    const hiddenRaw = await readFilesRecursive(path.join(folder, "tests/hidden"));
    const hiddenTests: CodeFile[] = hiddenRaw.map((f) => {
      const mappedPhase =
        manifest.hiddenTestPhases[f.rel] ?? manifest.hiddenTestPhases[`tests/${f.rel}`];
      return {
        path: sanitizeWorkspacePath(`tests/${f.rel}`),
        content: f.content,
        readOnly: true,
        ...(mappedPhase ? { phaseId: mappedPhase } : {}),
      };
    });

    const hiddenPhases: HiddenPhase[] = [];
    for (const ph of manifest.hiddenPhases) {
      const files: CodeFile[] = [];
      for (const relPath of ph.files) {
        const content = await fs.readFile(path.join(folder, relPath), "utf8");
        files.push({
          path: sanitizeWorkspacePath(relPath),
          content,
          readOnly: true,
        });
      }
      hiddenPhases.push({ id: ph.id, title: ph.title, files });
    }

    // Validate complete problem structure before persisting
    CreateProblemSchema.parse({
      slug: manifest.slug,
      title: manifest.title,
      descriptionMd,
      assistantContext: manifest.assistantContext,
      language: manifest.language,
      difficulty: manifest.difficulty,
      defaultDurationMin: manifest.defaultDurationMin,
      starterFiles,
      visibleTests,
      hiddenTests,
      hiddenPhases,
      rubric,
      defaultSystemPrompt: manifest.defaultSystemPrompt,
      defaultMaxAiTurns: manifest.defaultMaxAiTurns,
      defaultMaxAiTokens: manifest.defaultMaxAiTokens,
    });

    await prisma.problem.upsert({
      where: { slug: manifest.slug },
      update: {
        title: manifest.title,
        descriptionMd,
        assistantContext: manifest.assistantContext,
        language: manifest.language,
        difficulty: manifest.difficulty,
        defaultDurationMin: manifest.defaultDurationMin,
        starterFilesJson: JSON.stringify(starterFiles),
        visibleTestsJson: JSON.stringify(visibleTests),
        hiddenTestsJson: JSON.stringify(hiddenTests),
        hiddenPhasesJson: JSON.stringify(hiddenPhases),
        rubricJson: JSON.stringify(rubric),
        defaultSystemPrompt: manifest.defaultSystemPrompt,
        defaultMaxAiTurns: manifest.defaultMaxAiTurns,
        defaultMaxAiTokens: manifest.defaultMaxAiTokens,
        version: { increment: 1 },
      },
      create: {
        slug: manifest.slug,
        title: manifest.title,
        descriptionMd,
        assistantContext: manifest.assistantContext,
        language: manifest.language,
        difficulty: manifest.difficulty,
        defaultDurationMin: manifest.defaultDurationMin,
        version: 1,
        starterFilesJson: JSON.stringify(starterFiles),
        visibleTestsJson: JSON.stringify(visibleTests),
        hiddenTestsJson: JSON.stringify(hiddenTests),
        hiddenPhasesJson: JSON.stringify(hiddenPhases),
        rubricJson: JSON.stringify(rubric),
        defaultCodingModelId: defaultModel?.id ?? null,
        defaultSystemPrompt: manifest.defaultSystemPrompt,
        defaultMaxAiTurns: manifest.defaultMaxAiTurns,
        defaultMaxAiTokens: manifest.defaultMaxAiTokens,
      },
    });

    console.log(`Synced exercise "${manifest.slug}" (${manifest.title})`);
    synced += 1;
  }

  console.log(`Exercise sync complete: ${synced} exercise(s) upserted.`);
}

main()
  .catch((err) => {
    console.error("Exercise sync failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
