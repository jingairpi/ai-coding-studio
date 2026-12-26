import {
  canonicalizeExerciseForHash,
  ExercisePackageSchema,
  normalizeAndValidateExercise,
} from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";
import { serializeProblem } from "@/lib/problem-helpers";

const PatchProblemSchema = ExercisePackageSchema.partial();

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  const p = await prisma.problem.findUnique({
    where: { id },
    include: { _count: { select: { sessions: true } } },
  });
  if (!p) return Response.json({ error: "Problem not found" }, { status: 404 });

  return Response.json({ problem: serializeProblem(p) });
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
    const existing = await prisma.problem.findUnique({ where: { id } });
    if (!existing) {
      return Response.json({ error: "Problem not found" }, { status: 404 });
    }

    const patch = PatchProblemSchema.parse(await req.json());

    const mergedRaw = {
      slug: patch.slug ?? existing.slug,
      title: patch.title ?? existing.title,
      descriptionMd: patch.descriptionMd ?? existing.descriptionMd,
      assistantContext: patch.assistantContext ?? existing.assistantContext,
      language: patch.language ?? existing.language,
      difficulty: patch.difficulty ?? existing.difficulty,
      defaultDurationMin: patch.defaultDurationMin ?? existing.defaultDurationMin,
      starterFiles: patch.starterFiles ?? JSON.parse(existing.starterFilesJson),
      visibleTests: patch.visibleTests ?? JSON.parse(existing.visibleTestsJson),
      hiddenTests: patch.hiddenTests ?? JSON.parse(existing.hiddenTestsJson),
      hiddenPhases: patch.hiddenPhases ?? JSON.parse(existing.hiddenPhasesJson || "[]"),
      rubric: patch.rubric ?? JSON.parse(existing.rubricJson),
      defaultCodingModelId:
        patch.defaultCodingModelId !== undefined
          ? patch.defaultCodingModelId
          : existing.defaultCodingModelId,
      defaultSystemPrompt: patch.defaultSystemPrompt ?? existing.defaultSystemPrompt,
      defaultMaxAiTurns: patch.defaultMaxAiTurns ?? existing.defaultMaxAiTurns,
      defaultMaxAiTokens: patch.defaultMaxAiTokens ?? existing.defaultMaxAiTokens,
    };

    const normalized = normalizeAndValidateExercise(mergedRaw);

    if (normalized.slug !== existing.slug) {
      const collision = await prisma.problem.findUnique({ where: { slug: normalized.slug } });
      if (collision) {
        return Response.json(
          { error: `A problem with slug "${normalized.slug}" already exists.` },
          { status: 409 }
        );
      }
    }

    const prevCanonical = canonicalizeExerciseForHash({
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
      hiddenPhases: JSON.parse(existing.hiddenPhasesJson || "[]"),
      rubric: JSON.parse(existing.rubricJson),
      defaultSystemPrompt: existing.defaultSystemPrompt,
      defaultMaxAiTurns: existing.defaultMaxAiTurns,
      defaultMaxAiTokens: existing.defaultMaxAiTokens,
    });
    const nextCanonical = canonicalizeExerciseForHash(normalized);
    const contentChanged = prevCanonical !== nextCanonical;

    const updated = await prisma.problem.update({
      where: { id },
      data: {
        slug: normalized.slug,
        title: normalized.title,
        descriptionMd: normalized.descriptionMd,
        assistantContext: normalized.assistantContext,
        language: normalized.language,
        difficulty: normalized.difficulty,
        defaultDurationMin: normalized.defaultDurationMin,
        starterFilesJson: JSON.stringify(normalized.starterFiles),
        visibleTestsJson: JSON.stringify(normalized.visibleTests),
        hiddenTestsJson: JSON.stringify(normalized.hiddenTests),
        hiddenPhasesJson: JSON.stringify(normalized.hiddenPhases),
        rubricJson: JSON.stringify(normalized.rubric),
        defaultCodingModelId: normalized.defaultCodingModelId,
        defaultSystemPrompt: normalized.defaultSystemPrompt,
        defaultMaxAiTurns: normalized.defaultMaxAiTurns,
        defaultMaxAiTokens: normalized.defaultMaxAiTokens,
        ...(contentChanged ? { version: { increment: 1 } } : {}),
      },
      include: { _count: { select: { sessions: true } } },
    });

    return Response.json({ problem: serializeProblem(updated), unchanged: !contentChanged });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to update problem" },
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

  const existing = await prisma.problem.findUnique({
    where: { id },
    include: { _count: { select: { sessions: true } } },
  });
  if (!existing) {
    return Response.json({ error: "Problem not found" }, { status: 404 });
  }
  if (existing._count.sessions > 0) {
    return Response.json(
      {
        error: `Cannot delete problem "${existing.slug}" because ${existing._count.sessions} interview session(s) reference it.`,
      },
      { status: 409 }
    );
  }

  await prisma.problem.delete({ where: { id } });
  return Response.json({ ok: true, id });
}
