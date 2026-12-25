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
    const updateData: Record<string, unknown> = {};
    if (data.name !== undefined) updateData.name = data.name.trim();
    if (data.provider !== undefined) updateData.provider = data.provider;
    if (data.modelId !== undefined) updateData.modelId = data.modelId.trim();
    if (data.roleScope !== undefined) updateData.roleScope = data.roleScope;
    if (data.baseUrl !== undefined) updateData.baseUrl = data.baseUrl || null;
    if (data.apiKeyEnvVar !== undefined) updateData.apiKeyEnvVar = data.apiKeyEnvVar || null;
    if (data.temperature !== undefined) updateData.temperature = data.temperature;
    if (data.maxOutputTokens !== undefined) updateData.maxOutputTokens = data.maxOutputTokens;
    if (data.inputCostPer1k !== undefined) updateData.inputCostPer1k = data.inputCostPer1k;
    if (data.outputCostPer1k !== undefined) updateData.outputCostPer1k = data.outputCostPer1k;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    if (data.apiKey && data.apiKey.trim()) {
      updateData.encryptedApiKey = encryptSecret(data.apiKey.trim());
      updateData.maskedKeyHint = maskSecret(data.apiKey.trim());
    }

    const updated = await prisma.modelProfile.update({
      where: { id },
      data: updateData,
    });
    return Response.json({ model: serializeModelProfile(updated) });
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
