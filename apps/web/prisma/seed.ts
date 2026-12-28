import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { encryptSecret } from "@ais/ai";
import {
  computeExerciseHash,
  hashExistingDbProblem,
  loadAllExercises,
} from "../../../scripts/exercise-loader.ts";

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

  const ollamaEnabled = Boolean(process.env.OLLAMA_BASE_URL?.trim());
  const existingOllama = await prisma.modelProfile.findUnique({
    where: { name: "Ollama Qwen2.5-Coder 14B (Local)" },
  });
  if (!existingOllama) {
    await prisma.modelProfile.create({
      data: {
        name: "Ollama Qwen2.5-Coder 14B (Local)",
        provider: "OPENAI_COMPATIBLE",
        modelId: "qwen2.5-coder:14b",
        roleScope: "BOTH",
        baseUrl: process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434/v1",
        encryptedApiKey: encryptSecret("ollama"),
        maskedKeyHint: "olla...lama",
        temperature: 0.2,
        maxOutputTokens: 4096,
        inputCostPer1k: 0,
        outputCostPer1k: 0,
        enabled: ollamaEnabled,
      },
    });
  } else if (
    !ollamaEnabled &&
    existingOllama.enabled &&
    existingOllama.provider === "OPENAI_COMPATIBLE" &&
    existingOllama.modelId === "qwen2.5-coder:14b" &&
    existingOllama.baseUrl === "http://127.0.0.1:11434/v1" &&
    existingOllama.maskedKeyHint === "olla...lama" &&
    existingOllama.apiKeyEnvVar === null &&
    existingOllama.inputCostPer1k === 0 &&
    existingOllama.outputCostPer1k === 0
  ) {
    // Disable unmodified legacy factory-default Ollama profile on upgrade when OLLAMA_BASE_URL is unset
    // (independent of updatedAt, which session creation bumps for row locking)
    await prisma.modelProfile.update({
      where: { id: existingOllama.id },
      data: { enabled: false },
    });
  }

  const gpt6Luna = await prisma.modelProfile.upsert({
    where: { name: "GPT-6 Luna (OpenAI)" },
    update: {},
    create: {
      name: "GPT-6 Luna (OpenAI)",
      provider: "OPENAI",
      modelId: "gpt-6-luna",
      roleScope: "BOTH",
      apiKeyEnvVar: "OPENAI_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.0001,
      outputCostPer1k: 0.0005,
      enabled: Boolean(process.env.OPENAI_API_KEY?.trim()),
    },
  });
  if (
    gpt6Luna.provider === "OPENAI" &&
    gpt6Luna.modelId === "gpt-6-luna" &&
    gpt6Luna.inputCostPer1k === 0.002 &&
    gpt6Luna.outputCostPer1k === 0.008
  ) {
    await prisma.modelProfile.update({
      where: { id: gpt6Luna.id },
      data: { inputCostPer1k: 0.0001, outputCostPer1k: 0.0005 },
    });
  }

  await prisma.modelProfile.upsert({
    where: { name: "Claude Sonnet 4.6 (Anthropic)" },
    update: {},
    create: {
      name: "Claude Sonnet 4.6 (Anthropic)",
      provider: "ANTHROPIC",
      modelId: "claude-sonnet-4-6",
      roleScope: "BOTH",
      apiKeyEnvVar: "ANTHROPIC_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.003,
      outputCostPer1k: 0.015,
      enabled: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
    },
  });

  await prisma.modelProfile.upsert({
    where: { name: "Gemini 3.5 Flash-Lite (Google)" },
    update: {},
    create: {
      name: "Gemini 3.5 Flash-Lite (Google)",
      provider: "GOOGLE",
      modelId: "gemini-3.5-flash-lite",
      roleScope: "BOTH",
      apiKeyEnvVar: "GOOGLE_GENERATIVE_AI_API_KEY",
      temperature: 0.2,
      maxOutputTokens: 4096,
      inputCostPer1k: 0.0003,
      outputCostPer1k: 0.0025,
      enabled: Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()),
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

    const existingHash = hashExistingDbProblem(existing);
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
