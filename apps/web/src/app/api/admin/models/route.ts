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

export async function POST(req: Request) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;

  try {
    const data = CreateModelProfileSchema.parse(await req.json());
    const rawKey = data.apiKey?.trim() || null;

    const created = await prisma.modelProfile.create({
      data: {
        name: data.name.trim(),
        provider: data.provider,
        modelId: data.modelId.trim(),
        roleScope: data.roleScope,
        baseUrl: data.baseUrl?.trim() || null,
        apiKeyEnvVar: data.apiKeyEnvVar?.trim() || null,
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
