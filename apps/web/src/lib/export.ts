import {
  AiDimensionScoreSchema,
  AiPolicySnapshotSchema,
  DeterministicMetricsSchema,
  InterviewerOverrideSchema,
  ProblemSnapshotSchema,
  RubricSchema,
  parseJsonWithSchema,
  type BrandConfig,
} from "@ais/shared";
import { z } from "zod";
import { prisma } from "./prisma.ts";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function buildSessionExportPacket(
  sessionId: string,
  viewer?: { role: string; userId: string }
) {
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
  const aiPolicy = parseJsonWithSchema(session.aiPolicySnapshotJson, AiPolicySnapshotSchema);
  const codingModelSummary = aiPolicy.codingModel
    ? {
        id: aiPolicy.codingModel.id,
        name: aiPolicy.codingModel.name,
        provider: aiPolicy.codingModel.provider,
        modelId: aiPolicy.codingModel.modelId,
      }
    : session.codingModel;
  const evaluatorModelSummary = aiPolicy.evaluatorModel
    ? {
        id: aiPolicy.evaluatorModel.id,
        name: aiPolicy.evaluatorModel.name,
        provider: aiPolicy.evaluatorModel.provider,
        modelId: aiPolicy.evaluatorModel.modelId,
      }
    : session.evaluatorModel;

  const currentEval =
    session.evaluation && session.evaluation.evaluationEpoch === session.evaluationEpoch
      ? session.evaluation
      : null;

  const evalData = currentEval
    ? {
        status: currentEval.status,
        aiWeightedScore: currentEval.aiWeightedScore,
        finalWeightedScore: currentEval.finalWeightedScore,
        humanAiDelta: currentEval.humanAiDelta,
        decision: currentEval.decision,
        decisionRationale: currentEval.decisionRationale,
        decidedBy: currentEval.decidedBy?.name ?? null,
        decidedAt: currentEval.decidedAt?.toISOString() ?? null,
        aiSummary: currentEval.aiSummary,
        aiStrengths: JSON.parse(currentEval.aiStrengthsJson || "[]") as string[],
        aiRisks: JSON.parse(currentEval.aiRisksJson || "[]") as string[],
        openQuestionsForDebrief: JSON.parse(currentEval.openQuestionsJson || "[]") as string[],
        interviewerSummary: currentEval.interviewerSummary,
        metrics: (() => {
          if (!currentEval.deterministicMetricsJson || currentEval.deterministicMetricsJson === "{}") {
            return null;
          }
          try {
            return parseJsonWithSchema(
              currentEval.deterministicMetricsJson,
              DeterministicMetricsSchema
            );
          } catch {
            return null;
          }
        })(),
        aiDimensions:
          currentEval.status === "COMPLETED"
            ? parseJsonWithSchema(currentEval.aiDimensionScoresJson, z.array(AiDimensionScoreSchema))
            : [],
        interviewerOverrides: currentEval.interviewerOverridesJson
          ? parseJsonWithSchema(
              currentEval.interviewerOverridesJson,
              z.array(InterviewerOverrideSchema)
            )
          : [],
      }
    : null;

  const legacyRunFilterBySeq = new Map<number, string>();
  for (const evt of session.timeline) {
    if (evt.type !== "RUN_COMPLETED") continue;
    try {
      const p = JSON.parse(evt.payloadJson) as { testNameFilter?: string };
      if (typeof p.testNameFilter === "string" && p.testNameFilter.trim()) {
        legacyRunFilterBySeq.set(evt.seq, p.testNameFilter);
      }
    } catch {
      // ignore
    }
  }

  return {
    exportedAt: new Date().toISOString(),
    session: {
      id: session.id,
      status: session.status,
      evaluationEpoch: session.evaluationEpoch,
      candidateName: session.candidateName,
      candidateEmail: session.candidateEmail,
      interviewer: session.interviewer,
      codingModel: codingModelSummary,
      evaluatorModel: evaluatorModelSummary,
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
    revealedPhaseIds: JSON.parse(session.revealedPhaseIdsJson || "[]") as string[],
    rubric,
    evaluation: evalData,
    interviewerNotes: session.notes
      .filter((n) => !viewer || viewer.role === "ADMIN" || n.authorId === viewer.userId)
      .map((n) => ({
        elapsedSec: n.elapsedSec,
        rubricDimensionKey: n.rubricDimensionKey,
        author: n.author.name,
        content: n.content,
        createdAt: n.createdAt.toISOString(),
      })),
    runs: session.runs.map((r) => ({
      id: r.id,
      evaluationEpoch: r.evaluationEpoch,
      kind: r.kind,
      status: r.status,
      passedCount: r.passedCount,
      totalCount: r.totalCount,
      durationMs: r.durationMs,
      testNameFilter: r.testNameFilter ?? legacyRunFilterBySeq.get(r.seq) ?? null,
      createdAt: r.createdAt.toISOString(),
    })),
    aiTranscript: session.aiMessages.map((m) => ({
      id: m.id,
      role: m.role,
      planMode: m.planMode,
      content: m.content,
      appliedCount: m.appliedCount,
      hunksKept: m.hunksKept,
      hunksUndone: m.hunksUndone,
      tokens: m.inputTokens + m.outputTokens,
      createdAt: m.createdAt.toISOString(),
    })),
    finalFiles: (() => {
      const isSubmittedOrLater = [
        "SUBMITTED",
        "TIMED_OUT",
        "EVALUATING",
        "EVALUATION_FAILED",
        "REVIEWED",
        "DECIDED",
      ].includes(session.status);
      if (isSubmittedOrLater) {
        const submitSnap = [...session.snapshots].reverse().find((s) => s.trigger === "SUBMIT");
        if (submitSnap) {
          try {
            const parsed = JSON.parse(submitSnap.filesJson) as Array<{ path: string; content: string }>;
            return parsed.map((f) => ({ path: f.path, content: f.content }));
          } catch {
            // fallback to current files
          }
        }
      }
      return session.files.map((f) => ({
        path: f.path,
        content: f.content,
      }));
    })(),
    snapshotCount: session.snapshots.length,
    timelineCount: session.timeline.length,
  };
}

export type SessionExportPacket = NonNullable<Awaited<ReturnType<typeof buildSessionExportPacket>>>;

export function formatPacketAsMarkdown(packet: SessionExportPacket): string {
  const lines: string[] = [
    `# Interview Artifacts Packet — ${packet.session.candidateName}`,
    "",
    `- **Session ID**: \`${packet.session.id}\``,
    `- **Candidate**: ${packet.session.candidateName} (${packet.session.candidateEmail})`,
    `- **Problem**: ${packet.problem.title} (${packet.problem.language})`,
    `- **Interviewer**: ${packet.session.interviewer.name}`,
    `- **Status**: \`${packet.session.status}\``,
    `- **Coding AI Model**: ${packet.session.codingModel.name} (\`${packet.session.codingModel.modelId}\`)`,
    `- **AI Usage**: ${packet.session.aiTurnsUsed} turns, ${packet.session.aiTokensUsed} tokens (est. $${packet.session.estimatedCodingCostUsd.toFixed(4)})`,
    "",
  ];

  if (packet.evaluation) {
    lines.push("## Evaluation & Decision", "");
    lines.push(`- **Final Decision**: ${packet.evaluation.decision ?? "Pending"}`);
    lines.push(
      `- **AI Weighted Score**: ${packet.evaluation.aiWeightedScore !== null ? `${packet.evaluation.aiWeightedScore} / 100` : "Incomplete / Manual"}`
    );
    if (packet.evaluation.finalWeightedScore !== null) {
      const deltaLabel =
        packet.evaluation.humanAiDelta !== null
          ? String(packet.evaluation.humanAiDelta)
          : "N/A (Manual)";
      lines.push(
        `- **Final Weighted Score**: ${packet.evaluation.finalWeightedScore} / 100 (Human-AI Delta: ${deltaLabel})`
      );
    }
    lines.push("", `**AI Summary**: ${packet.evaluation.aiSummary}`, "");
    if (packet.evaluation.aiRisks.length > 0) {
      lines.push("### Risks & Integrity Warnings", "");
      for (const risk of packet.evaluation.aiRisks) {
        lines.push(`- ${risk}`);
      }
      lines.push("");
    }
    if (packet.evaluation.interviewerSummary) {
      lines.push(`**Interviewer Summary**: ${packet.evaluation.interviewerSummary}`, "");
    }
    if (packet.evaluation.decisionRationale) {
      lines.push(`**Decision Rationale**: ${packet.evaluation.decisionRationale}`, "");
    }
    if (packet.evaluation.openQuestionsForDebrief.length > 0) {
      lines.push("### Recommended Debrief Questions", "");
      for (const q of packet.evaluation.openQuestionsForDebrief) {
        lines.push(`- ${q}`);
      }
      lines.push("");
    }
    lines.push(
      `- **Revealed Phases**: ${packet.revealedPhaseIds.length > 0 ? packet.revealedPhaseIds.join(", ") : "Base problem only"}`
    );
    lines.push("### Rubric Breakdown", "");
    const revealedSet = new Set(packet.revealedPhaseIds);
    for (const rDim of packet.rubric) {
      const applicable = !rDim.phaseId || revealedSet.has(rDim.phaseId);
      if (!applicable) {
        lines.push(`- **${rDim.name}** (${rDim.weight}%): N/A (Phase Unrevealed)`);
        continue;
      }
      const aiDim = packet.evaluation.aiDimensions.find((d) => d.dimensionKey === rDim.key);
      const ov = packet.evaluation.interviewerOverrides.find((o) => o.dimensionKey === rDim.key);
      const aiLabel =
        aiDim && !aiDim.insufficientEvidence
          ? `AI=${aiDim.score}/4`
          : "AI=Insufficient evidence";
      const ovLabel = ov ? ` -> Final=${ov.score}/4` : "";
      const rationaleParts = [aiDim?.rationale, ov?.note ? `Interviewer note: ${ov.note}` : null].filter(Boolean);
      const rationale = rationaleParts.length > 0 ? rationaleParts.join(" | ") : "Manual evaluation";
      const evStr =
        aiDim && aiDim.evidenceRefs.length > 0
          ? ` *(Evidence: ${aiDim.evidenceRefs.join(", ")})*`
          : "";
      lines.push(`- **${rDim.name}** (${rDim.weight}%): ${aiLabel}${ovLabel} — ${rationale}${evStr}`);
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
    const scope = run.testNameFilter ? ` [filter: ${run.testNameFilter}]` : "";
    const epochTag =
      run.kind !== "VISIBLE" && typeof run.evaluationEpoch === "number"
        ? ` [evaluation epoch #${run.evaluationEpoch}]`
        : "";
    lines.push(
      `- \`${run.id}\` [${run.kind}]${epochTag}${scope} **${run.status}** (${run.passedCount}/${run.totalCount}, ${run.durationMs}ms)`
    );
  }
  lines.push("");

  lines.push("## AI Collaboration Transcript", "");
  for (const msg of packet.aiTranscript) {
    const planTag = msg.planMode ? ", planMode=true" : "";
    lines.push(
      `### ${msg.role} (\`${msg.id}\`, applied=${msg.appliedCount}, kept=${msg.hunksKept}, undone=${msg.hunksUndone}${planTag})`
    );
    lines.push(msg.content, "");
  }

  lines.push("## Final Workspace Files", "");
  for (const file of packet.finalFiles) {
    lines.push(`### \`${file.path}\``);
    const maxTicks = Math.max(
      3,
      ...Array.from(file.content.matchAll(/`+/g), (m) => m[0].length + 1)
    );
    const fence = "`".repeat(maxTicks);
    lines.push(fence, file.content, fence, "");
  }

  return lines.join("\n");
}

/**
 * Generates a self-contained single-file interactive HTML review packet
 * styled with the organization's BrandConfig so hiring committees can review offline.
 */
export function formatPacketAsHtml(packet: SessionExportPacket, brand: BrandConfig): string {
  const fallbackMonogram = escapeHtml(brand.appName.slice(0, 2).toUpperCase() || "AI");
  const logoHtml = brand.logoUrl
    ? `<img src="${escapeHtml(brand.logoUrl)}" alt="${escapeHtml(brand.appName)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" style="height:32px;width:32px;object-fit:contain;border-radius:8px;background:#fff;padding:2px;border:1px solid #e2e8f0;" /><div style="display:none;height:32px;width:32px;border-radius:8px;background:${escapeHtml(brand.primaryColor)};color:#fff;align-items:center;justify-content:center;font-weight:700;font-size:14px;">${fallbackMonogram}</div>`
    : `<div style="height:32px;width:32px;border-radius:8px;background:${escapeHtml(brand.primaryColor)};color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;">${fallbackMonogram}</div>`;

  const revealedSet = new Set(packet.revealedPhaseIds ?? []);
  const rubricRows = packet.rubric
    .map((rDim) => {
      const applicable = !rDim.phaseId || revealedSet.has(rDim.phaseId);
      if (!applicable) {
        return `<div class="card" style="opacity:0.65;">
          <div class="row-between">
            <strong>${escapeHtml(rDim.name)} (${rDim.weight}%)</strong>
            <span><em>N/A (Phase Unrevealed)</em></span>
          </div>
        </div>`;
      }
      const aiDim = packet.evaluation?.aiDimensions.find((d) => d.dimensionKey === rDim.key);
      const ov = packet.evaluation?.interviewerOverrides.find((o) => o.dimensionKey === rDim.key);
      const aiLabel =
        aiDim && !aiDim.insufficientEvidence
          ? `AI: <b>${aiDim.score}/4</b>`
          : `AI: <b>Insufficient evidence</b>`;
      const finalLabel = ov ? ` &rarr; Final: <b>${ov.score}/4</b>` : "";
      const refs = (aiDim?.evidenceRefs ?? [])
        .map((r) => `<code class="chip">${escapeHtml(r)}</code>`)
        .join(" ");
      const rationaleParts = [aiDim?.rationale, ov?.note ? `Interviewer note: ${ov.note}` : null].filter(Boolean);
      const rationale = rationaleParts.length > 0 ? rationaleParts.join(" | ") : "Manual evaluation";
      return `<div class="card">
        <div class="row-between">
          <strong>${escapeHtml(rDim.name)} (${rDim.weight}%)</strong>
          <span>${aiLabel}${finalLabel}</span>
        </div>
        <p>${escapeHtml(rationale)}</p>
        <div>${refs}</div>
      </div>`;
    })
    .join("");

  const debriefHtml =
    packet.evaluation && packet.evaluation.openQuestionsForDebrief.length > 0
      ? `<div class="card"><h3>Recommended Debrief Questions</h3><ul>${packet.evaluation.openQuestionsForDebrief
          .map((q) => `<li>${escapeHtml(q)}</li>`)
          .join("")}</ul></div>`
      : "";

  const chatHtml = packet.aiTranscript
    .map(
      (m) => `<div id="chat-${escapeHtml(m.id)}" class="card ${m.role === "USER" ? "user-msg" : ""}">
        <div class="meta"><b>${escapeHtml(m.role)}</b> <code class="chip">chat:${escapeHtml(m.id)}</code>${m.planMode ? " [Plan Mode]" : ""} • applied=${m.appliedCount} • kept=${m.hunksKept} • undone=${m.hunksUndone} • ${m.tokens} tok</div>
        <pre class="prose">${escapeHtml(m.content)}</pre>
      </div>`
    )
    .join("");

  const filesHtml = packet.finalFiles
    .map(
      (f) => `<div class="card">
        <div class="meta"><strong>${escapeHtml(f.path)}</strong></div>
        <pre class="code">${escapeHtml(f.content)}</pre>
      </div>`
    )
    .join("");

  const runsHtml = packet.runs
    .map(
      (r) =>
        `<tr><td><code>${escapeHtml(r.id)}</code></td><td>${escapeHtml(r.kind)}${r.kind !== "VISIBLE" && typeof r.evaluationEpoch === "number" ? ` <span class="meta">(epoch #${r.evaluationEpoch})</span>` : ""}</td><td>${r.testNameFilter ? `<code>${escapeHtml(r.testNameFilter)}</code>` : "Full suite"}</td><td><b>${escapeHtml(r.status)}</b></td><td>${r.passedCount}/${r.totalCount}</td><td>${r.durationMs}ms</td></tr>`
    )
    .join("");

  const notesHtml =
    packet.interviewerNotes.length > 0
      ? packet.interviewerNotes
          .map(
            (n) => `<div class="card"><div class="meta"><b>${escapeHtml(n.author)}</b> (+${n.elapsedSec}s)${n.rubricDimensionKey ? ` #${escapeHtml(n.rubricDimensionKey)}` : ""}</div><p>${escapeHtml(n.content)}</p></div>`
          )
          .join("")
      : `<div class="card">No interviewer notes recorded.</div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: https: http:;" />
<title>${escapeHtml(packet.session.candidateName)} — ${escapeHtml(brand.appName)} Review Packet</title>
<style>
  :root { --primary: ${escapeHtml(brand.primaryColor)}; --accent: ${escapeHtml(brand.accentColor)}; --surface: ${escapeHtml(brand.surfaceColor)}; --ide: ${escapeHtml(brand.ideSurfaceColor)}; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, Inter, sans-serif; background: var(--surface); color: #0f172a; line-height: 1.5; }
  header { background: #fff; border-bottom: 1px solid #e2e8f0; padding: 14px 24px; display: flex; align-items: center; justify-content: space-between; position: sticky; top: 0; z-index: 10; }
  .brand { display: flex; align-items: center; gap: 10px; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--primary); color: #fff; }
  main { max-width: 1100px; margin: 24px auto; padding: 0 20px 60px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .kpi { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px; }
  .kpi-label { font-size: 11px; color: #64748b; text-transform: uppercase; }
  .kpi-val { font-size: 20px; font-weight: 700; margin-top: 4px; }
  .tabs { display: flex; gap: 8px; border-bottom: 1px solid #e2e8f0; margin-bottom: 16px; }
  .tab { border: none; background: transparent; padding: 10px 14px; font-size: 13px; font-weight: 600; color: #64748b; cursor: pointer; border-bottom: 2px solid transparent; }
  .tab.active { color: var(--primary); border-bottom-color: var(--primary); }
  .panel { display: none; }
  .panel.active { display: block; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; margin-bottom: 12px; }
  .user-msg { border-left: 4px solid var(--primary); }
  .row-between { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .meta { font-size: 11px; color: #64748b; margin-bottom: 8px; }
  .chip { background: #f1f5f9; border: 1px solid #e2e8f0; padding: 2px 6px; border-radius: 6px; font-size: 11px; }
  pre.prose { white-space: pre-wrap; font-family: inherit; font-size: 13px; margin: 0; }
  pre.code { background: var(--ide); color: #f8fafc; padding: 14px; border-radius: 8px; overflow-x: auto; font-size: 12px; line-height: 1.5; margin: 0; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; font-size: 13px; }
  th, td { padding: 10px 12px; border-bottom: 1px solid #f1f5f9; text-align: left; }
  th { background: #f8fafc; font-size: 11px; text-transform: uppercase; color: #64748b; }
</style>
</head>
<body>
  <header>
    <div class="brand">
      ${logoHtml}
      <div>
        <div style="font-weight:700;font-size:14px;">${escapeHtml(brand.appName)}</div>
        <div style="font-size:11px;color:#64748b;">Offline Interview Review Packet • ${escapeHtml(packet.problem.title)}</div>
      </div>
    </div>
    <span class="badge">${escapeHtml(packet.evaluation?.decision ?? packet.session.status)}</span>
  </header>
  <main>
    <h1 style="margin:0 0 4px;">${escapeHtml(packet.session.candidateName)}</h1>
    <div style="font-size:13px;color:#64748b;margin-bottom:18px;">
      ${escapeHtml(packet.session.candidateEmail)} • Interviewer: ${escapeHtml(packet.session.interviewer.name)} • Model: ${escapeHtml(packet.session.codingModel.name)} • Revealed Phases: ${escapeHtml(packet.revealedPhaseIds.length > 0 ? packet.revealedPhaseIds.join(", ") : "Base problem only")} • Exported ${escapeHtml(packet.exportedAt)}
    </div>

    <div class="kpis">
      <div class="kpi"><div class="kpi-label">Final Score</div><div class="kpi-val">${packet.evaluation && packet.evaluation.finalWeightedScore !== null ? `${packet.evaluation.finalWeightedScore.toFixed(1)} / 100` : "Pending"}</div></div>
      <div class="kpi"><div class="kpi-label">AI Score</div><div class="kpi-val">${packet.evaluation && packet.evaluation.aiWeightedScore !== null ? `${packet.evaluation.aiWeightedScore.toFixed(1)} / 100` : "—"}</div></div>
      <div class="kpi"><div class="kpi-label">Hidden Tests</div><div class="kpi-val">${
        !packet.evaluation?.metrics
          ? "—"
          : packet.evaluation.metrics.hiddenApplicable === false
            ? "N/A"
            : packet.evaluation.metrics.hiddenStatus &&
                packet.evaluation.metrics.hiddenStatus !== "PASSED" &&
                packet.evaluation.metrics.hiddenStatus !== "FAILED"
              ? escapeHtml(
                  `${packet.evaluation.metrics.hiddenStatus} (${packet.evaluation.metrics.hiddenPassed}/${packet.evaluation.metrics.hiddenTotal})`
                )
              : `${packet.evaluation.metrics.hiddenPassed}/${packet.evaluation.metrics.hiddenTotal}`
      }</div></div>
      <div class="kpi"><div class="kpi-label">AI Turns / Tokens</div><div class="kpi-val">${packet.session.aiTurnsUsed} / ${packet.session.aiTokensUsed.toLocaleString()}</div></div>
    </div>

    <div class="tabs">
      <button class="tab active" onclick="showTab('eval', this)">Evaluation &amp; Debrief</button>
      <button class="tab" onclick="showTab('files', this)">Final Code (${packet.finalFiles.length})</button>
      <button class="tab" onclick="showTab('chat', this)">AI Transcript (${packet.aiTranscript.length})</button>
      <button class="tab" onclick="showTab('runs', this)">Test Runs (${packet.runs.length})</button>
      <button class="tab" onclick="showTab('notes', this)">Notes (${packet.interviewerNotes.length})</button>
    </div>

    <section id="tab-eval" class="panel active">
      ${packet.evaluation ? `<div class="card"><h3>AI Summary</h3><p>${escapeHtml(packet.evaluation.aiSummary)}</p>${packet.evaluation.aiRisks.length > 0 ? `<h3>Risks &amp; Integrity Warnings</h3><ul>${packet.evaluation.aiRisks.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>` : ""}${packet.evaluation.interviewerSummary ? `<h3>Interviewer Summary</h3><p>${escapeHtml(packet.evaluation.interviewerSummary)}</p>` : ""}${packet.evaluation.decisionRationale ? `<h3>Decision Rationale</h3><p>${escapeHtml(packet.evaluation.decisionRationale)}</p>` : ""}</div>` : ""}
      ${debriefHtml}
      ${rubricRows}
    </section>
    <section id="tab-files" class="panel">${filesHtml}</section>
    <section id="tab-chat" class="panel">${chatHtml || '<div class="card">No AI messages recorded.</div>'}</section>
    <section id="tab-runs" class="panel"><table><thead><tr><th>Run ID</th><th>Kind</th><th>Scope</th><th>Status</th><th>Passed</th><th>Duration</th></tr></thead><tbody>${runsHtml}</tbody></table></section>
    <section id="tab-notes" class="panel">${notesHtml}</section>
  </main>
  <script>
    function showTab(name, btn) {
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.getElementById('tab-' + name).classList.add('active');
      btn.classList.add('active');
    }
  </script>
</body>
</html>`;
}
