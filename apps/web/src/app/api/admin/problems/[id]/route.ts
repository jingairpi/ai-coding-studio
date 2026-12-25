import { CreateProblemSchema, sanitizeWorkspacePath } from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";

const PatchProblemSchema = CreateProblemSchema.partial();

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  const p = await prisma.problem.findUnique({ where: { id } });
  if (!p) return Response.json({ error: "Problem not found" }, { status: 404 });

  return Response.json({
    problem: {
      id: p.id,
      slug: p.slug,
      title: p.title,
      descriptionMd: p.descriptionMd,
      language: p.language,
      difficulty: p.difficulty,
      defaultDurationMin: p.defaultDurationMin,
      version: p.version,
      starterFiles: JSON.parse(p.starterFilesJson),
      visibleTests: JSON.parse(p.visibleTestsJson),
      hiddenTests: JSON.parse(p.hiddenTestsJson),
      rubric: JSON.parse(p.rubricJson),
      defaultCodingModelId: p.defaultCodingModelId,
      defaultSystemPrompt: p.defaultSystemPrompt,
      defaultMaxAiTurns: p.defaultMaxAiTurns,
      defaultMaxAiTokens: p.defaultMaxAiTokens,
    },
  });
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
    const data = PatchProblemSchema.parse(await req.json());
    const updateData: Record<string, unknown> = {
      version: { increment: 1 },
    };
    if (data.title !== undefined) updateData.title = data.title;
    if (data.descriptionMd !== undefined) updateData.descriptionMd = data.descriptionMd;
    if (data.language !== undefined) updateData.language = data.language;
    if (data.difficulty !== undefined) updateData.difficulty = data.difficulty;
    if (data.defaultDurationMin !== undefined)
      updateData.defaultDurationMin = data.defaultDurationMin;
    if (data.starterFiles !== undefined) {
      updateData.starterFilesJson = JSON.stringify(
        data.starterFiles.map((f) => ({ ...f, path: sanitizeWorkspacePath(f.path) }))
      );
    }
    if (data.visibleTests !== undefined) {
      updateData.visibleTestsJson = JSON.stringify(
        data.visibleTests.map((f) => ({ ...f, path: sanitizeWorkspacePath(f.path), readOnly: true }))
      );
    }
    if (data.hiddenTests !== undefined) {
      updateData.hiddenTestsJson = JSON.stringify(
        data.hiddenTests.map((f) => ({ ...f, path: sanitizeWorkspacePath(f.path), readOnly: true }))
      );
    }
    if (data.rubric !== undefined) updateData.rubricJson = JSON.stringify(data.rubric);
    if (data.defaultCodingModelId !== undefined)
      updateData.defaultCodingModelId = data.defaultCodingModelId || null;
    if (data.defaultSystemPrompt !== undefined)
      updateData.defaultSystemPrompt = data.defaultSystemPrompt;
    if (data.defaultMaxAiTurns !== undefined)
      updateData.defaultMaxAiTurns = data.defaultMaxAiTurns;
    if (data.defaultMaxAiTokens !== undefined)
      updateData.defaultMaxAiTokens = data.defaultMaxAiTokens;

    const updated = await prisma.problem.update({
      where: { id },
      data: updateData,
    });
    return Response.json({
      problem: {
        id: updated.id,
        slug: updated.slug,
        title: updated.title,
        version: updated.version,
        rubric: JSON.parse(updated.rubricJson),
      },
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to update problem" },
      { status: 400 }
    );
  }
}
