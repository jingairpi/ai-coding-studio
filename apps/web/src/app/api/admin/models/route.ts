import { CreateModelProfileSchema, maskSecret } from "@ais/shared";
import { encryptSecret } from "@ais/ai";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";
import { serializeModelProfile } from "@/lib/session-service";

export async function GET() {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;

  const models = await prisma.modelProfile.findMany({
    orderBy: [{ enabled: "desc" }, { createdAt: "asc" }],
  });
  return Response.json({ models: models.map(serializeModelProfile) });
}

const ALLOWED_ENV_VAR_NAMES = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "OPENROUTER_API_KEY",
]);

function validateApiKeyEnvVar(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() || "";
  if (!trimmed) return null;
  if (ALLOWED_ENV_VAR_NAMES.has(trimmed) || /^AIS_LLM_[A-Z0-9_]{1,64}$/.test(trimmed)) {
    return trimmed;
  }
  throw new Error(
    "apiKeyEnvVar must be an allowed provider variable (OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, OPENROUTER_API_KEY) or start with AIS_LLM_."
  );
}

export async function POST(req: Request) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;

  try {
    const data = CreateModelProfileSchema.parse(await req.json());
    const rawKey = data.apiKey?.trim() || null;
    const safeEnvVar = validateApiKeyEnvVar(data.apiKeyEnvVar);

    const existing = await prisma.modelProfile.findUnique({ where: { name: data.name.trim() } });
    if (existing) {
      return Response.json(
        { error: `A model profile named "${data.name.trim()}" already exists.` },
        { status: 409 }
      );
    }

    const created = await prisma.modelProfile.create({
      data: {
        name: data.name.trim(),
        provider: data.provider,
        modelId: data.modelId.trim(),
        roleScope: data.roleScope,
        baseUrl: data.baseUrl?.trim() || null,
        apiKeyEnvVar: safeEnvVar,
        encryptedApiKey: rawKey ? encryptSecret(rawKey) : null,
        maskedKeyHint: rawKey ? maskSecret(rawKey) : null,
        temperature: data.temperature,
        maxOutputTokens: data.maxOutputTokens,
        inputCostPer1k: data.inputCostPer1k,
        outputCostPer1k: data.outputCostPer1k,
        enabled: data.enabled,
      },
    });
    return Response.json({ model: serializeModelProfile(created) }, { status: 201 });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to create model profile" },
      { status: 400 }
    );
  }
}
