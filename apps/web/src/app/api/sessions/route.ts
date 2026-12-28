import crypto from "node:crypto";
import {
  AiPolicySnapshotSchema,
  assertNoPathHierarchyCollisions,
  CreateSessionSchema,
  estimateExerciseArchiveBytes,
  MAX_EXERCISE_PACKAGE_TAR_BYTES,
  ProblemSnapshotSchema,
  RubricSchema,
  type CodeFile,
} from "@ais/shared";
import { decryptSecret, encryptSecret, hasUsableModelKey, sha256Hex } from "@ais/ai";
import { requireStaff } from "@/lib/auth";
import { appendTimelineEvent } from "@/lib/event-bus";
import { ensureDbReady, prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  createWorkspaceSnapshot,
  recoverInterruptedSessionsOnce,
  toRuntimeModelConfig,
} from "@/lib/session-service";

export async function GET(req: Request) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  void recoverInterruptedSessionsOnce().catch(() => undefined);

  const url = new URL(req.url);
  const status = url.searchParams.get("status") || undefined;
  const search = url.searchParams.get("q")?.trim().toLowerCase() || undefined;

  const sessions = await prisma.interviewSession.findMany({
    where: {
      ...(status ? { status } : {}),
      ...(auth.staff.role === "ADMIN" ? {} : { interviewerId: auth.staff.userId }),
    },
    include: {
      problem: { select: { id: true, title: true, language: true, difficulty: true } },
      interviewer: { select: { id: true, name: true, email: true } },
      codingModel: { select: { id: true, name: true, provider: true, modelId: true } },
      evaluation: {
        select: {
          evaluationEpoch: true,
          status: true,
          aiWeightedScore: true,
          finalWeightedScore: true,
          humanAiDelta: true,
          decision: true,
        },
      },
      _count: {
        select: { runs: true, aiMessages: true, notes: true },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  // Lazily enforce timeouts on any expired ACTIVE sessions and reflect updated status in response
  let enforcedAny = false;
  for (const s of sessions) {
    if (s.status === "ACTIVE" && s.expiresAt && s.expiresAt.getTime() <= Date.now()) {
      const updated = await checkAndEnforceTimeout(s.id);
      if (updated && updated.status !== s.status) {
        s.status = updated.status;
        s.submittedAt = updated.submittedAt;
        enforcedAny = true;
      }
    }
  }
  const statusFiltered =
    enforcedAny && status ? sessions.filter((s) => s.status === status) : sessions;

  const filtered = search
    ? statusFiltered.filter(
        (s) =>
          s.candidateName.toLowerCase().includes(search) ||
          s.candidateEmail.toLowerCase().includes(search) ||
          s.problem.title.toLowerCase().includes(search)
      )
    : statusFiltered;

  return Response.json({
    sessions: filtered.map((s) => {
      let frozenCodingModel = s.codingModel;
      try {
        const parsedPolicy = AiPolicySnapshotSchema.safeParse(
          JSON.parse(s.aiPolicySnapshotJson || "{}")
        );
        if (parsedPolicy.success && parsedPolicy.data.codingModel) {
          frozenCodingModel = {
            id: parsedPolicy.data.codingModel.id,
            name: parsedPolicy.data.codingModel.name,
            provider: parsedPolicy.data.codingModel.provider,
            modelId: parsedPolicy.data.codingModel.modelId,
          };
        }
      } catch {
        // fallback to live relation
      }
      return {
        id: s.id,
        candidateName: s.candidateName,
        candidateEmail: s.candidateEmail,
        status: s.status,
        problem: s.problem,
        interviewer: s.interviewer,
        codingModel: frozenCodingModel,
        durationSec: s.durationSec,
        extraTimeSec: s.extraTimeSec,
        aiTurnsUsed: s.aiTurnsUsed,
        aiTokensUsed: s.aiTokensUsed,
        estimatedCodingCostUsd: s.estimatedCodingCostUsd,
        evaluation:
          s.evaluation && s.evaluation.evaluationEpoch === s.evaluationEpoch ? s.evaluation : null,
        counts: s._count,
        inviteToken:
          s.status === "SCHEDULED" || s.status === "LOBBY" || s.status === "ACTIVE"
            ? (() => {
                try {
                  return decryptSecret(s.inviteTokenEncrypted);
                } catch {
                  return null;
                }
              })()
            : null,
        startedAt: s.startedAt?.toISOString() ?? null,
        expiresAt: s.expiresAt?.toISOString() ?? null,
        submittedAt: s.submittedAt?.toISOString() ?? null,
        createdAt: s.createdAt.toISOString(),
      };
    }),
  });
}

export async function POST(req: Request) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;

  try {
    const data = CreateSessionSchema.parse(await req.json());

    const problem = await prisma.problem.findUnique({ where: { id: data.problemId } });
    if (!problem) {
      return Response.json({ error: "Problem not found" }, { status: 404 });
    }

    const enabledModels = await prisma.modelProfile.findMany({
      where: { enabled: true },
      orderBy: { createdAt: "asc" },
    });
    if (enabledModels.length === 0) {
      return Response.json({ error: "No enabled model profile configured" }, { status: 400 });
    }
    const isStrictProd =
      process.env.NODE_ENV === "production" &&
      process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK !== "true";

    const hasUsableKey = (m: (typeof enabledModels)[number]) =>
      hasUsableModelKey(toRuntimeModelConfig(m));

    const pickDefault = (role: "CODING" | "EVALUATOR") => {
      const eligible = enabledModels.filter(
        (m) => m.roleScope === role || m.roleScope === "BOTH"
      );
      const nonMockReady = eligible.find((m) => m.provider !== "MOCK" && hasUsableKey(m));
      return nonMockReady ?? eligible.find((m) => m.provider === "MOCK") ?? eligible[0] ?? null;
    };

    const defaultCoding = pickDefault("CODING");
    const defaultEvaluator = pickDefault("EVALUATOR");
    const validProblemDefault = enabledModels.find(
      (m) =>
        m.id === problem.defaultCodingModelId &&
        (m.roleScope === "CODING" || m.roleScope === "BOTH")
    );
    const codingModelId = data.codingModelId || validProblemDefault?.id || defaultCoding?.id;
    const evaluatorModelId = data.evaluatorModelId || defaultEvaluator?.id || codingModelId;

    if (!codingModelId || !evaluatorModelId) {
      return Response.json(
        { error: "No eligible coding or evaluator model profile is enabled" },
        { status: 400 }
      );
    }

    const starterFiles = JSON.parse(problem.starterFilesJson) as CodeFile[];
    const visibleTests = JSON.parse(problem.visibleTestsJson) as CodeFile[];
    const hiddenTests = JSON.parse(problem.hiddenTestsJson) as CodeFile[];

    const rawInviteToken = crypto.randomBytes(24).toString("base64url");
    const inviteTokenHash = sha256Hex(rawInviteToken);
    const inviteTokenEncrypted = encryptSecret(rawInviteToken);

    const problemSnapshot = ProblemSnapshotSchema.parse({
      title: problem.title,
      slug: problem.slug,
      descriptionMd: problem.descriptionMd,
      assistantContext: problem.assistantContext || "",
      language: problem.language,
      difficulty: problem.difficulty,
      version: problem.version,
      starterFiles,
      visibleTests,
      hiddenTests,
      hiddenPhases: JSON.parse(problem.hiddenPhasesJson || "[]"),
    });
    assertNoPathHierarchyCollisions([
      ...problemSnapshot.starterFiles.map((f) => f.path),
      ...problemSnapshot.visibleTests.map((t) => t.path),
      ...problemSnapshot.hiddenTests.map((t) => t.path),
      ...(problemSnapshot.hiddenPhases ?? []).flatMap((ph) => ph.files.map((f) => f.path)),
    ]);
    const archiveBytes = estimateExerciseArchiveBytes({
      starterFiles: problemSnapshot.starterFiles,
      visibleTests: problemSnapshot.visibleTests,
      hiddenTests: problemSnapshot.hiddenTests,
      hiddenPhases: problemSnapshot.hiddenPhases ?? [],
    });
    if (archiveBytes > MAX_EXERCISE_PACKAGE_TAR_BYTES) {
      return Response.json(
        {
          error: `Problem "${problem.slug}" exceeds the ${MAX_EXERCISE_PACKAGE_TAR_BYTES / 1024} KiB Kubernetes sandbox archive budget (${Math.ceil(archiveBytes / 1024)} KiB). Trim or re-sync the exercise before creating sessions.`,
        },
        { status: 400 }
      );
    }
    RubricSchema.parse(JSON.parse(problem.rubricJson));

    const durationSec = (data.durationMin ?? problem.defaultDurationMin) * 60;

    // Acquire row locks on the referenced ModelProfile(s) inside the creation transaction
    // so concurrent admin PATCH (provider/baseUrl changes) and session creation serialize cleanly.
    const txCreate = await prisma.$transaction(async (tx) => {
      const uniqueModelIds = Array.from(new Set([codingModelId, evaluatorModelId])).sort();
      for (const mid of uniqueModelIds) {
        await tx.modelProfile.updateMany({
          where: { id: mid },
          data: { updatedAt: new Date() },
        });
      }
      const [lockedCoding, lockedEvaluator] = await Promise.all([
        tx.modelProfile.findUnique({ where: { id: codingModelId } }),
        tx.modelProfile.findUnique({ where: { id: evaluatorModelId } }),
      ]);
      if (!lockedCoding || !lockedEvaluator) {
        return { error: "Selected model profile not found", status: 400 as const };
      }
      if (
        !lockedCoding.enabled ||
        (lockedCoding.roleScope !== "CODING" && lockedCoding.roleScope !== "BOTH")
      ) {
        return {
          error: `Model "${lockedCoding.name}" is disabled or not permitted for CODING scope.`,
          status: 400 as const,
        };
      }
      if (
        !lockedEvaluator.enabled ||
        (lockedEvaluator.roleScope !== "EVALUATOR" && lockedEvaluator.roleScope !== "BOTH")
      ) {
        return {
          error: `Model "${lockedEvaluator.name}" is disabled or not permitted for EVALUATOR scope.`,
          status: 400 as const,
        };
      }
      if (
        isStrictProd &&
        lockedEvaluator.provider === "MOCK" &&
        process.env.AIS_ALLOW_MOCK_EVALUATOR_IN_PROD !== "true"
      ) {
        return {
          error:
            "MOCK evaluator cannot be used for production interviews. Configure an enabled LLM evaluator profile in Admin -> AI Models.",
          status: 400 as const,
        };
      }

      const freezeModel = (m: typeof lockedCoding) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        modelId: m.modelId,
        baseUrl: m.baseUrl,
        temperature: m.temperature,
        maxOutputTokens: m.maxOutputTokens,
        inputCostPer1k: m.inputCostPer1k,
        outputCostPer1k: m.outputCostPer1k,
      });

      const aiPolicySnapshot = AiPolicySnapshotSchema.parse({
        systemPrompt: data.systemPrompt || problem.defaultSystemPrompt,
        maxTurns: data.maxAiTurns ?? problem.defaultMaxAiTurns,
        maxTokens: data.maxAiTokens ?? problem.defaultMaxAiTokens,
        allowFileContext: true,
        codingModel: freezeModel(lockedCoding),
        evaluatorModel: freezeModel(lockedEvaluator),
      });

      const createdRow = await tx.interviewSession.create({
        data: {
          inviteTokenHash,
          inviteTokenEncrypted,
          candidateName: data.candidateName.trim(),
          candidateEmail: data.candidateEmail.trim().toLowerCase(),
          status: "SCHEDULED",
          problemId: problem.id,
          interviewerId: auth.staff.userId,
          codingModelId,
          evaluatorModelId,
          problemVersion: problem.version,
          problemSnapshotJson: JSON.stringify(problemSnapshot),
          rubricSnapshotJson: problem.rubricJson,
          aiPolicySnapshotJson: JSON.stringify(aiPolicySnapshot),
          durationSec,
          files: {
            create: starterFiles.map((f) => ({
              path: f.path,
              content: f.content,
              readOnly: Boolean(f.readOnly),
            })),
          },
        },
        include: {
          problem: { select: { id: true, title: true, language: true } },
          codingModel: { select: { id: true, name: true, modelId: true } },
        },
      });
      return { created: createdRow };
    });

    if ("error" in txCreate) {
      return Response.json({ error: txCreate.error }, { status: txCreate.status });
    }
    const created = txCreate.created;

    await appendTimelineEvent({
      sessionId: created.id,
      type: "STATUS_CHANGED",
      actorRole: auth.staff.role,
      visibility: "INTERVIEWER_ONLY",
      payload: { to: "SCHEDULED", problemTitle: problem.title, problemVersion: problem.version },
    });
    await createWorkspaceSnapshot(created.id, "INIT");

    return Response.json(
      {
        session: {
          id: created.id,
          candidateName: created.candidateName,
          candidateEmail: created.candidateEmail,
          status: created.status,
          problem: created.problem,
          codingModel: created.codingModel,
          inviteToken: rawInviteToken,
          invitePath: `/i/${rawInviteToken}`,
        },
      },
      { status: 201 }
    );
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to create session" },
      { status: 400 }
    );
  }
}
