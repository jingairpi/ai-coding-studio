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

  const exercisePackage = {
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

  return new Response(JSON.stringify(exercisePackage, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${p.slug}.exercise.json"`,
    },
  });
}
