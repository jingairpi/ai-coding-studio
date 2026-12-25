import { CreateProblemSchema, sanitizeWorkspacePath } from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";

function serializeProblem(p: {
  id: string;
  slug: string;
  title: string;
  descriptionMd: string;
  assistantContext: string;
  language: string;
  difficulty: string;
  defaultDurationMin: number;
  version: number;
  starterFilesJson: string;
  visibleTestsJson: string;
  hiddenTestsJson: string;
  hiddenPhasesJson: string;
  rubricJson: string;
  defaultCodingModelId: string | null;
  defaultSystemPrompt: string;
  defaultMaxAiTurns: number;
  defaultMaxAiTokens: number;
  createdAt: Date;
  updatedAt: Date;
  _count?: { sessions: number };
}) {
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    descriptionMd: p.descriptionMd,
    assistantContext: p.assistantContext,
    language: p.language,
    difficulty: p.difficulty,
    defaultDurationMin: p.defaultDurationMin,
    version: p.version,
    starterFiles: JSON.parse(p.starterFilesJson),
    visibleTests: JSON.parse(p.visibleTestsJson),
    hiddenTests: JSON.parse(p.hiddenTestsJson),
    hiddenPhases: JSON.parse(p.hiddenPhasesJson || "[]"),
    rubric: JSON.parse(p.rubricJson),
    defaultCodingModelId: p.defaultCodingModelId,
    defaultSystemPrompt: p.defaultSystemPrompt,
    defaultMaxAiTurns: p.defaultMaxAiTurns,
    defaultMaxAiTokens: p.defaultMaxAiTokens,
    sessionCount: p._count?.sessions ?? 0,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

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
    const data = CreateProblemSchema.parse(await req.json());
    const starterFiles = data.starterFiles.map((f) => ({
      ...f,
      path: sanitizeWorkspacePath(f.path),
    }));
    const visibleTests = data.visibleTests.map((f) => ({
      ...f,
      path: sanitizeWorkspacePath(f.path),
      readOnly: true,
    }));
    const hiddenTests = data.hiddenTests.map((f) => ({
      ...f,
      path: sanitizeWorkspacePath(f.path),
      readOnly: true,
    }));

    const hiddenPhases = (data.hiddenPhases ?? []).map((ph) => ({
      ...ph,
      files: ph.files.map((f) => ({
        ...f,
        path: sanitizeWorkspacePath(f.path),
      })),
    }));

    const created = await prisma.problem.create({
      data: {
        slug: data.slug,
        title: data.title,
        descriptionMd: data.descriptionMd,
        assistantContext: data.assistantContext || "",
        language: data.language,
        difficulty: data.difficulty,
        defaultDurationMin: data.defaultDurationMin,
        version: 1,
        starterFilesJson: JSON.stringify(starterFiles),
        visibleTestsJson: JSON.stringify(visibleTests),
        hiddenTestsJson: JSON.stringify(hiddenTests),
        hiddenPhasesJson: JSON.stringify(hiddenPhases),
        rubricJson: JSON.stringify(data.rubric),
        defaultCodingModelId: data.defaultCodingModelId || null,
        defaultSystemPrompt: data.defaultSystemPrompt,
        defaultMaxAiTurns: data.defaultMaxAiTurns,
        defaultMaxAiTokens: data.defaultMaxAiTokens,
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
