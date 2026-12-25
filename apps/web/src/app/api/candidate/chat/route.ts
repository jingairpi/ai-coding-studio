import { z } from "zod";
import {
  AiPolicySnapshotSchema,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
} from "@ais/shared";
import { runCodingAssistant } from "@ais/ai";
import { appendTimelineEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  requireCandidateSession,
  toRuntimeModelConfig,
} from "@/lib/session-service";

const ChatRequestSchema = z.object({
  message: z.string().min(1).max(6000),
  activeFilePath: z.string().max(200).optional().nullable(),
  selectedCode: z.string().max(20_000).optional().nullable(),
  includeLastTestOutput: z.boolean().default(true),
});

export async function POST(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const latest = await checkAndEnforceTimeout(auth.session.id);
  if (!latest || latest.status !== "ACTIVE") {
    return Response.json({ error: "Interview session is not active." }, { status: 409 });
  }

  let body: z.infer<typeof ChatRequestSchema>;
  try {
    body = ChatRequestSchema.parse(await req.json());
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Invalid chat payload" },
      { status: 400 }
    );
  }

  const aiPolicy = parseJsonWithSchema(latest.aiPolicySnapshotJson, AiPolicySnapshotSchema);
  const problemSnapshot = parseJsonWithSchema(latest.problemSnapshotJson, ProblemSnapshotSchema);

  // Stage 3 DV-04: Atomic turn reservation before calling upstream LLM
  const reserved = await prisma.interviewSession.updateMany({
    where: {
      id: latest.id,
      status: "ACTIVE",
      aiTurnsUsed: { lt: aiPolicy.maxTurns },
      aiTokensUsed: { lt: aiPolicy.maxTokens },
    },
    data: { aiTurnsUsed: { increment: 1 } },
  });

  if (reserved.count === 0) {
    return Response.json(
      {
        error: `AI assistant budget reached (${aiPolicy.maxTurns} turns / ${aiPolicy.maxTokens} tokens max). You can continue editing and running tests directly.`,
      },
      { status: 429 }
    );
  }

  const [files, historyRecords, lastVisibleRun] = await Promise.all([
    prisma.workspaceFile.findMany({ where: { sessionId: latest.id } }),
    prisma.aiMessage.findMany({
      where: { sessionId: latest.id },
      orderBy: { seq: "asc" },
    }),
    body.includeLastTestOutput
      ? prisma.executionRun.findFirst({
          where: { sessionId: latest.id, kind: "VISIBLE" },
          orderBy: { seq: "desc" },
        })
      : Promise.resolve(null),
  ]);

  const activeFile =
    aiPolicy.allowFileContext && body.activeFilePath
      ? files.find((f) => f.path === body.activeFilePath) ?? null
      : null;

  const lastTestText = lastVisibleRun
    ? [
        `Status: ${lastVisibleRun.status} (${lastVisibleRun.passedCount}/${lastVisibleRun.totalCount})`,
        lastVisibleRun.stdout,
        lastVisibleRun.stderr,
      ]
        .filter(Boolean)
        .join("\n")
    : null;

  const userEvt = await appendTimelineEvent({
    sessionId: latest.id,
    type: "AI_PROMPT",
    actorRole: "CANDIDATE",
    visibility: "INTERVIEWER_ONLY",
    payload: {
      activeFilePath: activeFile?.path ?? null,
      preview: body.message.slice(0, 160),
    },
  });

  const userMessageRecord = await prisma.aiMessage.create({
    data: {
      sessionId: latest.id,
      seq: userEvt.seq,
      role: "USER",
      content: body.message.trim(),
      contextMetaJson: JSON.stringify({
        activeFile: activeFile?.path ?? null,
        hasSelection: Boolean(body.selectedCode?.trim()),
        includedLastError: Boolean(lastTestText),
      }),
      modelId: auth.session.codingModel.modelId,
    },
  });

  try {
    const aiReply = await runCodingAssistant(toRuntimeModelConfig(auth.session.codingModel), {
      problemTitle: problemSnapshot.title,
      problemDescriptionMd: problemSnapshot.descriptionMd,
      language: problemSnapshot.language,
      systemPrompt: aiPolicy.systemPrompt,
      activeFile: activeFile ? { path: activeFile.path, content: activeFile.content } : null,
      selectedCode: body.selectedCode,
      lastVisibleTestOutput: lastTestText,
      history: historyRecords.map((h) => ({
        role: h.role === "USER" ? "user" : "assistant",
        content: h.content,
      })),
      userMessage: body.message.trim(),
    });

    const totalTokensDelta = aiReply.inputTokens + aiReply.outputTokens;
    await prisma.interviewSession.update({
      where: { id: latest.id },
      data: {
        aiTokensUsed: { increment: totalTokensDelta },
        estimatedCodingCostUsd: { increment: aiReply.estimatedCostUsd },
      },
    });

    const assistantEvt = await appendTimelineEvent({
      sessionId: latest.id,
      type: "AI_RESPONSE",
      actorRole: "SYSTEM",
      visibility: "INTERVIEWER_ONLY",
      payload: {
        modelId: auth.session.codingModel.modelId,
        inputTokens: aiReply.inputTokens,
        outputTokens: aiReply.outputTokens,
        latencyMs: aiReply.latencyMs,
      },
    });

    const assistantRecord = await prisma.aiMessage.create({
      data: {
        sessionId: latest.id,
        seq: assistantEvt.seq,
        role: "ASSISTANT",
        content: aiReply.content,
        modelId: auth.session.codingModel.modelId,
        inputTokens: aiReply.inputTokens,
        outputTokens: aiReply.outputTokens,
        latencyMs: aiReply.latencyMs,
        estimatedCostUsd: aiReply.estimatedCostUsd,
      },
    });

    const refreshed = await prisma.interviewSession.findUnique({ where: { id: latest.id } });

    return Response.json({
      userMessage: {
        id: userMessageRecord.id,
        seq: userMessageRecord.seq,
        role: userMessageRecord.role,
        content: userMessageRecord.content,
        appliedCount: 0,
        createdAt: userMessageRecord.createdAt.toISOString(),
      },
      assistantMessage: {
        id: assistantRecord.id,
        seq: assistantRecord.seq,
        role: assistantRecord.role,
        content: assistantRecord.content,
        appliedCount: 0,
        createdAt: assistantRecord.createdAt.toISOString(),
      },
      budget: {
        turnsUsed: refreshed?.aiTurnsUsed ?? latest.aiTurnsUsed + 1,
        turnsRemaining: Math.max(0, aiPolicy.maxTurns - (refreshed?.aiTurnsUsed ?? latest.aiTurnsUsed + 1)),
        tokensUsed: refreshed?.aiTokensUsed ?? latest.aiTokensUsed + totalTokensDelta,
        tokensRemaining: Math.max(
          0,
          aiPolicy.maxTokens - (refreshed?.aiTokensUsed ?? latest.aiTokensUsed + totalTokensDelta)
        ),
      },
    });
  } catch (err) {
    // Refund reserved turn if upstream provider fails
    await prisma.interviewSession.update({
      where: { id: latest.id },
      data: { aiTurnsUsed: { decrement: 1 } },
    });
    return Response.json(
      { error: err instanceof Error ? err.message : "Coding AI request failed" },
      { status: 502 }
    );
  }
}
