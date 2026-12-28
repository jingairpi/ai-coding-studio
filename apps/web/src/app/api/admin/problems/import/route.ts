import {
  canonicalizeExerciseForHash,
  normalizeAndValidateExercise,
  resolveRubricFromTemplate,
  type RubricDimension,
} from "@ais/shared";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";
import { loadStandardRubricTemplates, serializeProblem } from "@/lib/problem-helpers";

interface ImportPayloadWithRubricRef {
  rubricRef?:
    | string
    | {
        templateId: string;
        weightOverrides?: Record<string, number>;
        removeKeys?: string[];
        addDimensions?: RubricDimension[];
      };
  rubric?: unknown;
  dryRun?: boolean;
  [key: string]: unknown;
}

export async function POST(req: Request) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;

  try {
    const url = new URL(req.url);
    const body = (await req.json()) as ImportPayloadWithRubricRef;
    // Honor dryRun ONLY from query param (never let a dryRun:true key inside imported JSON spoof commit!)
    const dryRun = url.searchParams.get("dryRun") === "1";

    const candidatePayload: Record<string, unknown> = { ...body };
    const explicitDefaultModelProvided = Object.prototype.hasOwnProperty.call(
      body,
      "defaultCodingModelId"
    );
    delete candidatePayload.dryRun;

    if (Object.prototype.hasOwnProperty.call(candidatePayload, "hiddenTestPhases")) {
      return Response.json(
        {
          error:
            "Top-level `hiddenTestPhases` is only used in Git folder manifests (exercise.json). In JSON ExercisePackage imports, set `phaseId` directly on each matching entry in `hiddenTests[]`.",
        },
        { status: 400 }
      );
    }

    if (candidatePayload.rubric && body.rubricRef) {
      return Response.json(
        { error: "Specify either rubric or rubricRef, not both." },
        { status: 400 }
      );
    }

    // Resolve optional standardized rubricRef if rubric is omitted
    if (!candidatePayload.rubric && body.rubricRef) {
      const templates = await loadStandardRubricTemplates();
      const refObj =
        typeof body.rubricRef === "string" ? { templateId: body.rubricRef } : body.rubricRef;
      const tpl = templates.find((t) => t.id === refObj.templateId);
      if (!tpl) {
        return Response.json(
          {
            error: `Unknown rubricRef templateId "${refObj.templateId}". Available: ${templates.map((t) => t.id).join(", ")}`,
          },
          { status: 400 }
        );
      }
      candidatePayload.rubric = resolveRubricFromTemplate(tpl, {
        weightOverrides: refObj.weightOverrides,
        removeKeys: refObj.removeKeys,
        addDimensions: refObj.addDimensions,
      });
    }
    delete candidatePayload.rubricRef;

    const normalized = normalizeAndValidateExercise(candidatePayload);
    const existing = await prisma.problem.findUnique({
      where: { slug: normalized.slug },
      include: { _count: { select: { sessions: true } } },
    });

    let action: "CREATE" | "UPDATE" | "UNCHANGED" = "CREATE";
    let contentChanged = true;
    if (existing) {
      let prevCanonical: string | null = null;
      try {
        const existingPkg = {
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
          hiddenPhases: JSON.parse(existing.hiddenPhasesJson),
          rubric: JSON.parse(existing.rubricJson),
          defaultSystemPrompt: existing.defaultSystemPrompt,
          defaultMaxAiTurns: existing.defaultMaxAiTurns,
          defaultMaxAiTokens: existing.defaultMaxAiTokens,
        };
        // Re-validate persisted DB record so invalid legacy records (e.g. array anchors)
        // are never falsely treated as UNCHANGED during a corrective import.
        normalizeAndValidateExercise(existingPkg);
        prevCanonical = canonicalizeExerciseForHash(existingPkg);
      } catch {
        prevCanonical = null;
      }
      const nextCanonical = canonicalizeExerciseForHash(normalized);
      contentChanged = prevCanonical !== nextCanonical;
      const modelChanged =
        explicitDefaultModelProvided &&
        normalized.defaultCodingModelId !== existing.defaultCodingModelId;
      action = !contentChanged && !modelChanged ? "UNCHANGED" : "UPDATE";
    }

    const summary = {
      slug: normalized.slug,
      title: normalized.title,
      language: normalized.language,
      difficulty: normalized.difficulty,
      starterFilesCount: normalized.starterFiles.length,
      visibleTestsCount: normalized.visibleTests.length,
      hiddenTestsCount: normalized.hiddenTests.length,
      hiddenPhasesCount: normalized.hiddenPhases.length,
      rubricDimensionCount: normalized.rubric.length,
      existingVersion: existing?.version ?? null,
      nextVersion:
        action === "CREATE"
          ? 1
          : action === "UPDATE" && contentChanged
            ? (existing?.version ?? 0) + 1
            : (existing?.version ?? 1),
    };

    if (dryRun) {
      return Response.json({ valid: true, dryRun: true, action, summary });
    }

    if (action === "UNCHANGED" && existing) {
      return Response.json({
        action,
        summary,
        problem: serializeProblem(existing),
      });
    }

    if (action === "UPDATE" && existing) {
      const updated = await prisma.problem.update({
        where: { id: existing.id },
        data: {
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
          defaultCodingModelId: explicitDefaultModelProvided
            ? normalized.defaultCodingModelId
            : existing.defaultCodingModelId,
          defaultSystemPrompt: normalized.defaultSystemPrompt,
          defaultMaxAiTurns: normalized.defaultMaxAiTurns,
          defaultMaxAiTokens: normalized.defaultMaxAiTokens,
          ...(contentChanged ? { version: { increment: 1 } } : {}),
        },
        include: { _count: { select: { sessions: true } } },
      });
      return Response.json({ action, summary, problem: serializeProblem(updated) });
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

    return Response.json({ action, summary, problem: serializeProblem(created) }, { status: 201 });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Exercise import failed" },
      { status: 400 }
    );
  }
}
