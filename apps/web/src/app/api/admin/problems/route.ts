import { normalizeAndValidateExercise } from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";
import { serializeProblem } from "@/lib/problem-helpers";

export async function GET() {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;

  const problems = await prisma.problem.findMany({
    orderBy: { createdAt: "desc" },
    include: { _count: { select: { sessions: true } } },
  });
  return Response.json({ problems: problems.map(serializeProblem) });
}

export async function POST(req: Request) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;

  try {
    const normalized = normalizeAndValidateExercise(await req.json());

    const existing = await prisma.problem.findUnique({ where: { slug: normalized.slug } });
    if (existing) {
      return Response.json(
        { error: `A problem with slug "${normalized.slug}" already exists.` },
        { status: 409 }
      );
    }

    const created = await prisma.problem.create({
      data: {
        slug: normalized.slug,
        title: normalized.title,
        descriptionMd: normalized.descriptionMd,
        assistantContext: normalized.assistantContext,
        language: normalized.language,
        difficulty: normalized.difficulty,
        defaultDurationMin: normalized.defaultDurationMin,
        version: 1,
        starterFilesJson: JSON.stringify(normalized.starterFiles),
        visibleTestsJson: JSON.stringify(normalized.visibleTests),
        hiddenTestsJson: JSON.stringify(normalized.hiddenTests),
        hiddenPhasesJson: JSON.stringify(normalized.hiddenPhases),
        rubricJson: JSON.stringify(normalized.rubric),
        defaultCodingModelId: normalized.defaultCodingModelId,
        defaultSystemPrompt: normalized.defaultSystemPrompt,
        defaultMaxAiTurns: normalized.defaultMaxAiTurns,
        defaultMaxAiTokens: normalized.defaultMaxAiTokens,
        createdById: auth.staff.userId,
      },
      include: { _count: { select: { sessions: true } } },
    });

    return Response.json({ problem: serializeProblem(created) }, { status: 201 });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to create problem" },
      { status: 400 }
    );
  }
}
