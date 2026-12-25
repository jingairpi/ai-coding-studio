import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";

const PORT = Number(process.env.DEMO_PORT || 3115);
const BASE_URL = process.env.DEMO_BASE_URL || `http://127.0.0.1:${PORT}`;
const RAW_DIR = path.resolve(process.cwd(), "test-results/demo-raw");
const VIEWPORT = { width: 1280, height: 760 };

async function waitForServer(url, timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

/**
 * Injects a crisp bottom-left role/chapter pill and visible click ripple
 * so viewers can track every role transition and interaction effortlessly.
 */
async function attachDemoOverlay(page, roleLabel, roleColor, stepTitle) {
  await page.evaluate(
    ({ roleLabel, roleColor, stepTitle }) => {
      let pill = document.getElementById("__ais_demo_pill");
      if (!pill) {
        pill = document.createElement("div");
        pill.id = "__ais_demo_pill";
        pill.style.cssText = [
          "position:fixed",
          "left:16px",
          "bottom:16px",
          "z-index:999999",
          "display:flex",
          "align-items:center",
          "gap:10px",
          "padding:8px 14px",
          "border-radius:9999px",
          "background:rgba(15,23,42,0.92)",
          "color:#f8fafc",
          "font-family:-apple-system,BlinkMacSystemFont,Inter,sans-serif",
          "font-size:13px",
          "font-weight:500",
          "box-shadow:0 10px 25px rgba(0,0,0,0.35)",
          "border:1px solid rgba(255,255,255,0.16)",
          "pointer-events:none",
          "backdrop-filter:blur(8px)",
        ].join(";");
        document.body.appendChild(pill);
      }
      pill.innerHTML = `<span style="display:inline-flex;align-items:center;padding:2px 9px;border-radius:9999px;background:${roleColor};color:#fff;font-size:11px;font-weight:700;letter-spacing:0.04em;">${roleLabel}</span><span>${stepTitle}</span>`;

      if (!window.__aisRippleInstalled) {
        window.__aisRippleInstalled = true;
        document.addEventListener(
          "click",
          (e) => {
            const dot = document.createElement("div");
            dot.style.cssText = [
              "position:fixed",
              `left:${e.clientX - 14}px`,
              `top:${e.clientY - 14}px`,
              "width:28px",
              "height:28px",
              "border-radius:9999px",
              "border:3px solid #6366f1",
              "background:rgba(99,102,241,0.22)",
              "pointer-events:none",
              "z-index:999998",
              "transition:transform 0.35s ease-out, opacity 0.35s ease-out",
              "transform:scale(0.6)",
              "opacity:1",
            ].join(";");
            document.body.appendChild(dot);
            requestAnimationFrame(() => {
              dot.style.transform = "scale(1.6)";
              dot.style.opacity = "0";
            });
            setTimeout(() => dot.remove(), 380);
          },
          true
        );
      }
    },
    { roleLabel, roleColor, stepTitle }
  );
}

async function pause(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function humanType(locator, text, delay = 14) {
  await locator.click();
  await locator.fill("");
  await locator.pressSequentially(text, { delay });
}

async function createRecordedContext(browser, clipName, storageState) {
  const clipDir = path.join(RAW_DIR, clipName);
  await fs.mkdir(clipDir, { recursive: true });
  const ctx = await browser.newContext({
    viewport: VIEWPORT,
    ...(storageState ? { storageState } : {}),
    recordVideo: { dir: clipDir, size: VIEWPORT },
  });
  const page = await ctx.newPage();
  return { ctx, page };
}

async function closeAndGetVideoPath(ctx, page) {
  const video = page.video();
  await ctx.close();
  return video.path();
}

async function main() {
  await fs.rm(RAW_DIR, { recursive: true, force: true });
  await fs.mkdir(RAW_DIR, { recursive: true });

  const nextBin = path.resolve(process.cwd(), "../../node_modules/.bin/next");
  const server = spawn(nextBin, ["start", "--port", String(PORT)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SANDBOX_MODE: "local-fallback",
      AIS_ALLOW_TRUSTED_LOCAL_FALLBACK: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stderr.on("data", (d) => process.stderr.write(`[next] ${d}`));
  await waitForServer(`${BASE_URL}/login`);

  const browser = await chromium.launch({ headless: true });
  const clips = [];

  try {
    // =========================================================================
    // SCENE 1 (~8s): ADMIN — Configurable Models & Neocloud Multi-File Rubrics
    // =========================================================================
    let adminStorage = null;
    {
      const { ctx, page } = await createRecordedContext(browser, "01-admin-setup");
      await page.goto(`${BASE_URL}/login`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "1/7 • Admin Sign-In — AI Model & Problem Rubric Setup");
      await pause(800);
      await page.getByTestId("quickfill-admin").click();
      await pause(300);
      await page.getByTestId("login-submit").click();
      await page.waitForURL("**/admin");

      await page.goto(`${BASE_URL}/admin/branding`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "1/7 • Configurable Branding — Custom Logo & Color Theme Presets");
      await pause(1200);
      await page.getByTestId("brand-preset-neocloud-emerald").click();
      await pause(900);
      await page.getByTestId("brand-preset-indigo-studio").click();
      await pause(500);

      await page.goto(`${BASE_URL}/admin/users`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "1/7 • Multi-User Team Management — Concurrent Interviewer Accounts");
      await pause(1200);

      await page.goto(`${BASE_URL}/admin/models`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "1/7 • Configurable AI Models (Local Ollama, OpenAI, Anthropic, Gemini)");
      await pause(1600);

      await page.goto(`${BASE_URL}/admin/problems`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "2/7 • Multi-File Problems, Hidden Phases & Weighted Rubric");
      await pause(1800);

      adminStorage = await ctx.storageState();
      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 2 (~9s): INTERVIEWER — Create Session & Open Live SSE Console
    // =========================================================================
    let sessionId = "";
    let inviteToken = "";
    let interviewerStorage = null;

    {
      const { ctx, page } = await createRecordedContext(browser, "02-interviewer-create");
      await page.goto(`${BASE_URL}/login`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "3/7 • Interviewer Console — Schedule Neocloud Incident Interview");
      await pause(600);
      await page.getByTestId("quickfill-interviewer").click();
      await pause(250);
      await page.getByTestId("login-submit").click();
      await page.waitForURL("**/interviewer");
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "3/7 • Create Session: GPU Node Health & Remediation Controller (Python)");
      await pause(700);

      await page.getByTestId("open-create-session-modal").click();
      await pause(450);
      await humanType(page.getByTestId("create-candidate-name"), "Ada Lovelace", 20);
      await humanType(page.getByTestId("create-candidate-email"), "ada@neocloud.dev", 16);

      const problemSelect = page.getByTestId("create-problem-select");
      const pyVal = await problemSelect
        .locator("option", { hasText: "GPU Node Health & Remediation Controller (Python)" })
        .first()
        .getAttribute("value");
      await problemSelect.selectOption(pyVal);
      await pause(700);

      const [createRes] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes("/api/sessions") && r.request().method() === "POST"
        ),
        page.getByTestId("confirm-create-session-btn").click(),
      ]);
      const json = await createRes.json();
      sessionId = json.session.id;
      inviteToken = json.session.inviteToken;

      await pause(600);
      await page.goto(`${BASE_URL}/interviewer/sessions/${sessionId}`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "3/7 • Live SSE Console Ready — One-Time Candidate Link Generated");
      await pause(1800);

      interviewerStorage = await ctx.storageState();
      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 3 (~18s): CANDIDATE — Lobby -> Failing Tests -> Fix 4 Modules w/ AI -> Pass
    // =========================================================================
    let candidateStorage = null;
    {
      const { ctx, page } = await createRecordedContext(browser, "03-candidate-coding");
      await page.goto(`${BASE_URL}/i/${inviteToken}`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "CANDIDATE", "#059669", "4/7 • Candidate Lobby — Transparent Recording & AI Budget Notice");
      await pause(1500);
      await page.getByTestId("consent-checkbox").check();
      await pause(300);
      await page.getByTestId("start-interview-btn").click();
      await page.getByTestId("run-tests-btn").waitFor({ state: "visible" });
      await pause(900);

      await attachDemoOverlay(page, "CANDIDATE", "#059669", "4/7 • Run Visible Tests on 6-File Starter Repo -> 4 Incidents Failing");
      await page.getByTestId("run-tests-btn").click();
      await page.getByTestId("test-run-summary").waitFor({ state: "visible" });
      await pause(1800);

      const pyFixSteps = [
        {
          file: "policy.py",
          prompt: "Fix INC-401 XID 31 user fault classification in policy.py",
          banner: "4/7 • Fix INC-401 (policy.py) via Contextual AI Chat + One-Click Apply",
          pauseAfter: 1100,
        },
        {
          file: "state_store.py",
          prompt: "Fix INC-402 stale heartbeat revival in state_store.py",
          banner: "4/7 • Fix INC-402 (state_store.py) — Prevent Stale Heartbeat Revival",
          pauseAfter: 800,
        },
        {
          file: "blast_radius.py",
          prompt: "Fix INC-403 blast radius draining projection in blast_radius.py",
          banner: "4/7 • Fix INC-403 (blast_radius.py) — Project Post-Isolation Ratio",
          pauseAfter: 800,
        },
        {
          file: "controller.py",
          prompt: "Fix INC-404 duplicate hardware ticket deduplication in controller.py",
          banner: "4/7 • Fix INC-404 (controller.py) — Idempotent Hardware Tickets",
          pauseAfter: 900,
        },
      ];

      for (let i = 0; i < pyFixSteps.length; i++) {
        const step = pyFixSteps[i];
        await attachDemoOverlay(page, "CANDIDATE", "#059669", step.banner);
        await page.getByRole("button", { name: step.file, exact: true }).first().click();
        await pause(200);
        if (i === 0) {
          await humanType(page.getByTestId("ai-chat-input"), step.prompt, 10);
        } else {
          await page.getByTestId("ai-chat-input").fill(step.prompt);
          await pause(200);
        }
        await page.getByTestId("ai-chat-send").click();
        const applyBtns = page.locator('[data-testid^="apply-code-btn-"]');
        await applyBtns.nth(i).waitFor({ state: "visible" });
        await pause(350);
        await applyBtns.last().click();
        if (i === 0) {
          await page.getByTestId("ai-hunk-review-bar").waitFor({ state: "visible" });
          await attachDemoOverlay(page, "CANDIDATE", "#059669", "4/7 • Inline Hunk Diff Review (Keep / Undo) Preserving Ctrl+Z");
          await pause(1100);
          await page.getByTestId("hunk-keep-all").click();
        }
        await pause(step.pauseAfter);
      }

      await attachDemoOverlay(page, "CANDIDATE", "#059669", "4/7 • Re-Run Visible Tests -> All 3/3 Incident Suites PASSED");
      await page.getByTestId("run-tests-btn").click();
      await page.locator('[data-testid="test-run-summary"]:has-text("PASSED")').waitFor();
      await pause(2000);

      candidateStorage = await ctx.storageState();
      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 4A (~6.5s): INTERVIEWER — Live Sync, Phase 2 Follow-Up & Private Note
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "04a-interviewer-live", interviewerStorage);
      await page.goto(`${BASE_URL}/interviewer/sessions/${sessionId}`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "5/7 • Live Console: Presence, Follow Switch & One-Click Phase 2 Reveal");
      await pause(1500);

      await page.getByTestId("reveal-phase-phase-2-flapping").click();
      await pause(1000);

      await page.getByTestId("console-tab-notes").click();
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "5/7 • Private Timestamped Notes & Full Session Audit Timeline");
      await page
        .getByTestId("interviewer-note-input")
        .fill("Candidate traced all 4 INC tickets cleanly, reviewed inline AI diffs, and verified tests.");
      await pause(250);
      await page.getByTestId("interviewer-note-submit").click();
      await pause(1200);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 4B (~4.5s): CANDIDATE — Sees Phase 2 Follow-Up & Submits
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "04b-candidate-submit", candidateStorage);
      await page.goto(`${BASE_URL}/i/${inviteToken}`, { waitUntil: "networkidle" });
      await page.getByTestId("revealed-phase-banner").waitFor({ state: "visible" });
      await page.getByTestId("open-revealed-phase-btn").click();
      await attachDemoOverlay(page, "CANDIDATE", "#059669", "5/7 • Live Revealed Phase 2 Brief Opened -> Confirm & Submit");
      await pause(1300);
      await page.getByTestId("submit-interview-btn").click();
      await page.getByTestId("submit-confirm-modal").waitFor({ state: "visible" });
      await pause(1000);
      await page.getByTestId("confirm-submit-btn").click();
      await page.getByTestId("candidate-submitted-view").waitFor({ state: "visible" });
      await pause(1200);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 5 (~10s): INTERVIEWER — Grounded Auto-Eval, Rubric Override & Decision
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "05-interviewer-eval", interviewerStorage);
      await page.goto(`${BASE_URL}/interviewer/sessions/${sessionId}`, { waitUntil: "networkidle" });
      await page.locator('[data-testid="console-session-status"]:has-text("REVIEWED")').waitFor({
        timeout: 20_000,
      });
      await page.getByTestId("console-tab-evaluation").click();
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "6/7 • Grounded Auto-Eval (Hidden 4/4) — Click Evidence to Jump to Code");
      await pause(1600);

      // Showcase one-click Evidence Jump -> Frozen Snapshot Line Highlight -> back to Evaluation
      const firstEvBtn = page.getByTestId("evidence-ref-btn").first();
      if (await firstEvBtn.isVisible()) {
        await firstEvBtn.click();
        await pause(1300);
        await page.getByTestId("console-tab-evaluation").click();
        await pause(600);
      }

      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "6/7 • Rubric Calibration, Override Rationale & Final Decision Lock");
      await page.getByTestId("override-score-ai_verification").selectOption("4");
      await page
        .getByTestId("override-note-ai_verification")
        .fill("Verified every AI hunk with explicit tests before accepting.");
      await page.getByTestId("decision-select").selectOption("STRONG_HIRE");
      await page
        .getByTestId("interviewer-summary-input")
        .fill("Strong fleet-SRE instincts: immediately isolated XID 31 user fault vs fatal hardware XIDs.");
      await page
        .getByTestId("decision-rationale-input")
        .fill("Preserved blast-radius, stale-heartbeat, and ticket-idempotency invariants cleanly across all 4 modules.");
      await pause(600);
      await page.getByTestId("submit-decision-btn").click();
      await page.getByTestId("decision-recorded-banner").waitFor({ state: "visible" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "6/7 • Final Decision Locked (STRONG_HIRE) + Export MD/JSON Artifacts");
      await pause(2200);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 6 (~6s): ADMIN — Organization Analytics Dashboard
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "06-admin-analytics", adminStorage);
      await page.goto(`${BASE_URL}/admin`, { waitUntil: "networkidle" });
      await page.getByTestId("kpi-total-sessions").waitFor({ state: "visible" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "7/7 • Admin Analytics — Hire Rate, Hidden Pass %, AI Cost & Calibration");
      await pause(2400);
      await page.evaluate(() => window.scrollTo({ top: 380, behavior: "smooth" }));
      await pause(2400);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    await fs.writeFile(path.join(RAW_DIR, "clips.json"), JSON.stringify(clips, null, 2));
    console.log("Recorded clips:", clips);
  } finally {
    await browser.close();
    server.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
