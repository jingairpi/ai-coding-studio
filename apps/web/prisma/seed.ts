import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { encryptSecret } from "@ais/ai";
import {
  computeExerciseHash,
  loadAllExercises,
  validateNormalizedExercise,
} from "../../../scripts/exercise-loader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

const prisma = new PrismaClient();

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

async function main() {
  const adminEmail = (process.env.SEED_ADMIN_EMAIL || "admin@studio.local").trim().toLowerCase();
  const adminPassword = process.env.SEED_ADMIN_PASSWORD || "admin123!";
  const interviewerEmail = (process.env.SEED_INTERVIEWER_EMAIL || "interviewer@studio.local")
    .trim()
    .toLowerCase();
  const interviewerPassword = process.env.SEED_INTERVIEWER_PASSWORD || "interviewer123!";

  const admin = await prisma.user.upsert({
    where: { email: adminEmail },
    update: {},
    create: {
      email: adminEmail,
      name: "Alex Chen (Admin)",
      role: "ADMIN",
      passwordHash: hashPassword(adminPassword),
    },
  });

  await prisma.user.upsert({
    where: { email: interviewerEmail },
    update: {},
    create: {
      email: interviewerEmail,
      name: "Jordan Lin (Interviewer)",
      role: "INTERVIEWER",
      passwordHash: hashPassword(interviewerPassword),
    },
  });

  const mockCodingModel = await prisma.modelProfile.upsert({
    where: { name: "Studio Mock Coder (Built-in)" },
    update: {},
    create: {
      name: "Studio Mock Coder (Built-in)",
      provider: "MOCK",
      modelId: "mock-coder-v1",
      roleScope: "BOTH",
      temperature: 0.2,
      maxOutputTokens: 2048,
      inputCostPer1k: 0,
      outputCostPer1k: 0,
      enabled: true,
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "Ollama Qwen2.5-Coder 14B (Local)" },
    update: {},
    create: {
      name: "Ollama Qwen2.5-Coder 14B (Local)",
      provider: "OPENAI_COMPATIBLE",
      modelId: "qwen2.5-coder:14b",
      roleScope: "BOTH",
      baseUrl: "http://127.0.0.1:11434/v1",
      encryptedApiKey: encryptSecret("ollama"),
      maskedKeyHint: "olla...lama",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0,
      outputCostPer1k: 0,
      enabled: true,
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "GPT-4o (OpenAI)" },
    update: {},
    create: {
      name: "GPT-4o (OpenAI)",
      provider: "OPENAI",
      modelId: "gpt-4o",
      roleScope: "BOTH",
      apiKeyEnvVar: "OPENAI_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.0025,
      outputCostPer1k: 0.01,
      enabled: true,
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "Claude 3.7 Sonnet (Anthropic)" },
    update: {},
    create: {
      name: "Claude 3.7 Sonnet (Anthropic)",
      provider: "ANTHROPIC",
      modelId: "claude-3-7-sonnet-20250219",
      roleScope: "BOTH",
      apiKeyEnvVar: "ANTHROPIC_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.003,
      outputCostPer1k: 0.015,
      enabled: true,
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "Gemini 2.5 Pro (Google)" },
    update: {},
    create: {
      name: "Gemini 2.5 Pro (Google)",
      provider: "GOOGLE",
      modelId: "gemini-2.5-pro",
      roleScope: "BOTH",
      apiKeyEnvVar: "GOOGLE_GENERATIVE_AI_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.00125,
      outputCostPer1k: 0.01,
      enabled: true,
    },
  });

  await prisma.brandConfig.upsert({
    where: { id: "default" },
    update: {},
    create: {
      id: "default",
      appName: "AI Interview Studio",
      tagline: "Technical Assessment Platform",
      logoUrl: null,
      primaryColor: "#4f46e5",
      accentColor: "#059669",
      surfaceColor: "#f8fafc",
      ideSurfaceColor: "#0f172a",
    },
  });

  // Load and sync all standardized sample exercises from exercises/ (single source of truth)
  const exercisesDir = path.join(repoRoot, "exercises");
  const { exercises } = await loadAllExercises(exercisesDir);

  for (const ex of exercises) {
    const incomingHash = computeExerciseHash(ex);
    const existing = await prisma.problem.findUnique({ where: { slug: ex.slug } });
    if (!existing) {
      await prisma.problem.create({
        data: {
          slug: ex.slug,
          title: ex.title,
          descriptionMd: ex.descriptionMd,
          assistantContext: ex.assistantContext,
          language: ex.language,
          difficulty: ex.difficulty,
          defaultDurationMin: ex.defaultDurationMin,
          version: 1,
          starterFilesJson: JSON.stringify(ex.starterFiles),
          visibleTestsJson: JSON.stringify(ex.visibleTests),
          hiddenTestsJson: JSON.stringify(ex.hiddenTests),
          hiddenPhasesJson: JSON.stringify(ex.hiddenPhases),
          rubricJson: JSON.stringify(ex.rubric),
          defaultCodingModelId: mockCodingModel.id,
          defaultSystemPrompt: ex.defaultSystemPrompt,
          defaultMaxAiTurns: ex.defaultMaxAiTurns,
          defaultMaxAiTokens: ex.defaultMaxAiTokens,
          createdById: admin.id,
        },
      });
      continue;
    }

    let existingHash: string | null = null;
    try {
      const existingPayload = {
        slug: existing.slug,
        title: existing.title,
        descriptionMd: existing.descriptionMd,
        assistantContext: existing.assistantContext,
        language: existing.language,
        difficulty: existing.difficulty,
        defaultDurationMin: existing.defaultDurationMin,
        starterFiles: JSON.parse(existing.starterFilesJson),
        visibleTests: JSON.parse(existing.visibleTestsJson),
        hiddenTests: JSON.parse(existing.hiddenTestsJson),
        hiddenPhases: JSON.parse(existing.hiddenPhasesJson),
        rubric: JSON.parse(existing.rubricJson),
        defaultSystemPrompt: existing.defaultSystemPrompt,
        defaultMaxAiTurns: existing.defaultMaxAiTurns,
        defaultMaxAiTokens: existing.defaultMaxAiTokens,
      };
      validateNormalizedExercise(existingPayload);
      existingHash = computeExerciseHash(existingPayload);
    } catch {
      existingHash = null;
    }
    if (existingHash !== incomingHash) {
      await prisma.problem.update({
        where: { slug: ex.slug },
        data: {
          title: ex.title,
          descriptionMd: ex.descriptionMd,
          assistantContext: ex.assistantContext,
          language: ex.language,
          difficulty: ex.difficulty,
          defaultDurationMin: ex.defaultDurationMin,
          starterFilesJson: JSON.stringify(ex.starterFiles),
          visibleTestsJson: JSON.stringify(ex.visibleTests),
          hiddenTestsJson: JSON.stringify(ex.hiddenTests),
          hiddenPhasesJson: JSON.stringify(ex.hiddenPhases),
          rubricJson: JSON.stringify(ex.rubric),
          defaultSystemPrompt: ex.defaultSystemPrompt,
          defaultMaxAiTurns: ex.defaultMaxAiTurns,
          defaultMaxAiTokens: ex.defaultMaxAiTokens,
          version: { increment: 1 },
        },
      });
    }
  }

  console.log(`Seed completed successfully (${exercises.length} standardized exercises loaded).`);
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
