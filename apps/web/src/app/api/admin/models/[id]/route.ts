import { z } from "zod";
import { maskSecret, ModelProviderSchema, ModelRoleScopeSchema } from "@ais/shared";
import { encryptSecret } from "@ais/ai";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";
import { serializeModelProfile } from "@/lib/session-service";

const UpdateModelSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  provider: ModelProviderSchema.optional(),
  modelId: z.string().min(1).max(120).optional(),
  roleScope: ModelRoleScopeSchema.optional(),
  baseUrl: z.string().url().optional().or(z.literal("")).nullable(),
  apiKeyEnvVar: z.string().max(80).optional().or(z.literal("")).nullable(),
  apiKey: z.string().max(400).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(128).max(32000).optional(),
  inputCostPer1k: z.number().min(0).optional(),
  outputCostPer1k: z.number().min(0).optional(),
  enabled: z.boolean().optional(),
});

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

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  try {
    const data = UpdateModelSchema.parse(await req.json());
    const txRes = await prisma.$transaction(async (tx) => {
      // Acquire row-level write lock on ModelProfile so concurrent session creation
      // targeting this profile serializes cleanly on PostgreSQL.
      const touched = await tx.modelProfile.updateMany({
        where: { id },
        data: { updatedAt: new Date() },
      });
      if (touched.count === 0) {
        return { kind: "NOT_FOUND" as const };
      }

      const existing = await tx.modelProfile.findUnique({
        where: { id },
        select: { provider: true, baseUrl: true },
      });
      if (!existing) {
        return { kind: "NOT_FOUND" as const };
      }

      const endpointChanged =
        (data.baseUrl !== undefined && (data.baseUrl || null) !== existing.baseUrl) ||
        (data.provider !== undefined && data.provider !== existing.provider);

      if (endpointChanged) {
        const openSessionCount = await tx.interviewSession.count({
          where: {
            status: { not: "DECIDED" },
            OR: [{ codingModelId: id }, { evaluatorModelId: id }],
          },
        });
        if (openSessionCount > 0) {
          return { kind: "CONFLICT" as const, openSessionCount };
        }
      }

      const updateData: Record<string, unknown> = {};
      if (data.name !== undefined) updateData.name = data.name.trim();
      if (data.provider !== undefined) updateData.provider = data.provider;
      if (data.modelId !== undefined) updateData.modelId = data.modelId.trim();
      if (data.roleScope !== undefined) updateData.roleScope = data.roleScope;
      if (data.baseUrl !== undefined) updateData.baseUrl = data.baseUrl || null;
      if (data.apiKeyEnvVar !== undefined) {
        updateData.apiKeyEnvVar = validateApiKeyEnvVar(data.apiKeyEnvVar);
      } else if (endpointChanged) {
        updateData.apiKeyEnvVar = null;
      }
      if (data.temperature !== undefined) updateData.temperature = data.temperature;
      if (data.maxOutputTokens !== undefined) updateData.maxOutputTokens = data.maxOutputTokens;
      if (data.inputCostPer1k !== undefined) updateData.inputCostPer1k = data.inputCostPer1k;
      if (data.outputCostPer1k !== undefined) updateData.outputCostPer1k = data.outputCostPer1k;
      if (data.enabled !== undefined) updateData.enabled = data.enabled;
      if (data.apiKey && data.apiKey.trim()) {
        updateData.encryptedApiKey = encryptSecret(data.apiKey.trim());
        updateData.maskedKeyHint = maskSecret(data.apiKey.trim());
      } else if (endpointChanged) {
        // Never forward a previously saved secret to a newly changed provider or baseUrl.
        updateData.encryptedApiKey = null;
        updateData.maskedKeyHint = null;
      }

      const updated = await tx.modelProfile.update({
        where: { id },
        data: updateData,
      });
      return { kind: "UPDATED" as const, updated };
    });

    if (txRes.kind === "NOT_FOUND") {
      return Response.json({ error: "Model profile not found" }, { status: 404 });
    }
    if (txRes.kind === "CONFLICT") {
      return Response.json(
        {
          error: `Cannot change provider or baseUrl while ${txRes.openSessionCount} open (undecided) session(s) reference this model profile. Create a new model profile instead.`,
        },
        { status: 409 }
      );
    }
    return Response.json({ model: serializeModelProfile(txRes.updated) });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to update model profile" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  const usageCount = await prisma.interviewSession.count({
    where: { OR: [{ codingModelId: id }, { evaluatorModelId: id }] },
  });
  if (usageCount > 0) {
    const disabled = await prisma.modelProfile.update({
      where: { id },
      data: { enabled: false },
    });
    return Response.json({
      model: serializeModelProfile(disabled),
      note: "Model is referenced by past sessions and was disabled instead of deleted.",
    });
  }

  await prisma.modelProfile.delete({ where: { id } });
  return Response.json({ deleted: true });
}
