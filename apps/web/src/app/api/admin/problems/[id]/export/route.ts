import { normalizeAndValidateExercise } from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";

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

  let exercisePackage;
  try {
    const rawPackage = {
      slug: p.slug,
      title: p.title,
      descriptionMd: p.descriptionMd,
      assistantContext: p.assistantContext,
      language: p.language,
      difficulty: p.difficulty,
      defaultDurationMin: p.defaultDurationMin,
      starterFiles: JSON.parse(p.starterFilesJson),
      visibleTests: JSON.parse(p.visibleTestsJson),
      hiddenTests: JSON.parse(p.hiddenTestsJson),
      hiddenPhases: JSON.parse(p.hiddenPhasesJson || "[]"),
      rubric: JSON.parse(p.rubricJson),
      defaultSystemPrompt: p.defaultSystemPrompt,
      defaultMaxAiTurns: p.defaultMaxAiTurns,
      defaultMaxAiTokens: p.defaultMaxAiTokens,
    };
    // Omit instance-local defaultCodingModelId from portable exports so re-importing an
    // unchanged package preserves the target instance's configured default coding model.
    const { defaultCodingModelId: _instanceLocalModelId, ...portable } =
      normalizeAndValidateExercise(rawPackage);
    void _instanceLocalModelId;
    exercisePackage = portable;
  } catch (err) {
    return Response.json(
      {
        error: `Persisted problem "${p.slug}" failed canonical ExercisePackage validation and cannot be exported until repaired via sync or re-import: ${err instanceof Error ? err.message : String(err)}`,
      },
      { status: 422 }
    );
  }

  return new Response(JSON.stringify(exercisePackage, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${p.slug}.exercise.json"`,
    },
  });
}
