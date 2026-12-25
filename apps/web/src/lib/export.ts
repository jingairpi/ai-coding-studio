import {
  AiDimensionScoreSchema,
  DeterministicMetricsSchema,
  InterviewerOverrideSchema,
  ProblemSnapshotSchema,
  RubricSchema,
  parseJsonWithSchema,
} from "@ais/shared";
import { z } from "zod";
import { prisma } from "./prisma.ts";

export async function buildSessionExportPacket(sessionId: string) {
  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    include: {
      interviewer: { select: { id: true, name: true, email: true } },
      codingModel: { select: { id: true, name: true, provider: true, modelId: true } },
      evaluatorModel: { select: { id: true, name: true, provider: true, modelId: true } },
      files: true,
      snapshots: { orderBy: { seq: "asc" } },
      aiMessages: { orderBy: { seq: "asc" } },
      runs: { orderBy: { seq: "asc" } },
      notes: {
        orderBy: { createdAt: "asc" },
        include: { author: { select: { name: true, email: true } } },
      },
      timeline: { orderBy: { seq: "asc" } },
      evaluation: {
        include: { decidedBy: { select: { name: true, email: true } } },
      },
    },
  });

  if (!session) return null;

  const problem = parseJsonWithSchema(session.problemSnapshotJson, ProblemSnapshotSchema);
  const rubric = parseJsonWithSchema(session.rubricSnapshotJson, RubricSchema);

  const evalData = session.evaluation
    ? {
        status: session.evaluation.status,
        aiWeightedScore: session.evaluation.aiWeightedScore,
        finalWeightedScore: session.evaluation.finalWeightedScore,
        humanAiDelta: session.evaluation.humanAiDelta,
        decision: session.evaluation.decision,
        decisionRationale: session.evaluation.decisionRationale,
        decidedBy: session.evaluation.decidedBy?.name ?? null,
        decidedAt: session.evaluation.decidedAt?.toISOString() ?? null,
        aiSummary: session.evaluation.aiSummary,
        aiStrengths: JSON.parse(session.evaluation.aiStrengthsJson || "[]") as string[],
        aiRisks: JSON.parse(session.evaluation.aiRisksJson || "[]") as string[],
        interviewerSummary: session.evaluation.interviewerSummary,
        metrics:
          session.evaluation.status === "COMPLETED"
            ? parseJsonWithSchema(session.evaluation.deterministicMetricsJson, DeterministicMetricsSchema)
            : null,
        aiDimensions:
          session.evaluation.status === "COMPLETED"
            ? parseJsonWithSchema(session.evaluation.aiDimensionScoresJson, z.array(AiDimensionScoreSchema))
            : [],
        interviewerOverrides: session.evaluation.interviewerOverridesJson
          ? parseJsonWithSchema(
              session.evaluation.interviewerOverridesJson,
              z.array(InterviewerOverrideSchema)
            )
          : [],
      }
    : null;

  return {
    exportedAt: new Date().toISOString(),
    session: {
      id: session.id,
      status: session.status,
      candidateName: session.candidateName,
      candidateEmail: session.candidateEmail,
      interviewer: session.interviewer,
      codingModel: session.codingModel,
      evaluatorModel: session.evaluatorModel,
      startedAt: session.startedAt?.toISOString() ?? null,
      submittedAt: session.submittedAt?.toISOString() ?? null,
      aiTurnsUsed: session.aiTurnsUsed,
      aiTokensUsed: session.aiTokensUsed,
      estimatedCodingCostUsd: session.estimatedCodingCostUsd,
    },
    problem: {
      title: problem.title,
      language: problem.language,
      difficulty: problem.difficulty,
      version: problem.version,
    },
    rubric,
    evaluation: evalData,
    interviewerNotes: session.notes.map((n) => ({
      elapsedSec: n.elapsedSec,
      rubricDimensionKey: n.rubricDimensionKey,
      author: n.author.name,
      content: n.content,
      createdAt: n.createdAt.toISOString(),
    })),
    runs: session.runs.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      passedCount: r.passedCount,
      totalCount: r.totalCount,
      durationMs: r.durationMs,
      createdAt: r.createdAt.toISOString(),
    })),
    aiTranscript: session.aiMessages.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      appliedCount: m.appliedCount,
      tokens: m.inputTokens + m.outputTokens,
      createdAt: m.createdAt.toISOString(),
    })),
    finalFiles: session.files.map((f) => ({
      path: f.path,
      content: f.content,
    })),
    snapshotCount: session.snapshots.length,
    timelineCount: session.timeline.length,
  };
}

export function formatPacketAsMarkdown(
  packet: NonNullable<Awaited<ReturnType<typeof buildSessionExportPacket>>>
): string {
  const lines: string[] = [
    `# Interview Artifacts Packet — ${packet.session.candidateName}`,
    "",
    `- **Session ID**: \`${packet.session.id}\``,
    `- **Candidate**: ${packet.session.candidateName} (${packet.session.candidateEmail})`,
    `- **Problem**: ${packet.problem.title} (${packet.problem.language}, v${packet.problem.version})`,
    `- **Interviewer**: ${packet.session.interviewer.name}`,
    `- **Status**: \`${packet.session.status}\``,
    `- **Coding AI Model**: ${packet.session.codingModel.name} (\`${packet.session.codingModel.modelId}\`)`,
    `- **AI Usage**: ${packet.session.aiTurnsUsed} turns, ${packet.session.aiTokensUsed} tokens (est. $${packet.session.estimatedCodingCostUsd.toFixed(4)})`,
    "",
  ];

  if (packet.evaluation) {
    lines.push("## Evaluation & Decision", "");
    lines.push(`- **Final Decision**: ${packet.evaluation.decision ?? "Pending"}`);
    lines.push(`- **AI Weighted Score**: ${packet.evaluation.aiWeightedScore} / 100`);
    if (packet.evaluation.finalWeightedScore !== null) {
      lines.push(
        `- **Final Weighted Score**: ${packet.evaluation.finalWeightedScore} / 100 (Human-AI Delta: ${packet.evaluation.humanAiDelta})`
      );
    }
    lines.push("", `**AI Summary**: ${packet.evaluation.aiSummary}`, "");
    if (packet.evaluation.interviewerSummary) {
      lines.push(`**Interviewer Summary**: ${packet.evaluation.interviewerSummary}`, "");
    }
    if (packet.evaluation.decisionRationale) {
      lines.push(`**Decision Rationale**: ${packet.evaluation.decisionRationale}`, "");
    }
    lines.push("### Rubric Breakdown", "");
    for (const dim of packet.evaluation.aiDimensions) {
      const ov = packet.evaluation.interviewerOverrides.find(
        (o) => o.dimensionKey === dim.dimensionKey
      );
      lines.push(
        `- **${dim.dimensionKey}**: AI=${dim.score}/4${ov ? ` -> Interviewer=${ov.score}/4` : ""} — ${dim.rationale} *(Evidence: ${dim.evidenceRefs.join(", ")})*`
      );
    }
    lines.push("");
  }

  if (packet.interviewerNotes.length > 0) {
    lines.push("## Interviewer Notes", "");
    for (const note of packet.interviewerNotes) {
      lines.push(
        `- [${note.elapsedSec}s] **${note.author}**${note.rubricDimensionKey ? ` (#${note.rubricDimensionKey})` : ""}: ${note.content}`
      );
    }
    lines.push("");
  }

  lines.push("## Execution Runs", "");
  for (const run of packet.runs) {
    lines.push(
      `- \`${run.id}\` [${run.kind}] **${run.status}** (${run.passedCount}/${run.totalCount}, ${run.durationMs}ms)`
    );
  }
  lines.push("");

  lines.push("## AI Collaboration Transcript", "");
  for (const msg of packet.aiTranscript) {
    lines.push(`### ${msg.role} (\`${msg.id}\`, applied=${msg.appliedCount})`);
    lines.push(msg.content, "");
  }

  lines.push("## Final Workspace Files", "");
  for (const file of packet.finalFiles) {
    lines.push(`### \`${file.path}\``);
    lines.push("```", file.content, "```", "");
  }

  return lines.join("\n");
}
