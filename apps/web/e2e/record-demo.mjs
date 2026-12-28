import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_DIR, "../..");
const PORT = Number(process.env.DEMO_PORT || 3115);
const EXTERNAL_BASE_URL = process.env.DEMO_BASE_URL || "";
const BASE_URL = EXTERNAL_BASE_URL || `http://127.0.0.1:${PORT}`;
const RAW_DIR = path.join(WEB_DIR, "test-results/demo-raw");
const DEMO_OUT_DIR = path.join(REPO_ROOT, "docs/demo");
const VIEWPORT = { width: 1280, height: 720 };

async function readRefFile(slug, relPath) {
  return fs.readFile(path.join(REPO_ROOT, "exercises", slug, "reference-solution", relPath), "utf8");
}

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
 * Injects a sleek compact bottom-right chapter pill and click ripple so viewers can follow
 * every role transition without obscuring the bottom-left test drawer or analytics cards.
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
          "right:14px",
          "bottom:12px",
          "z-index:999999",
          "display:flex",
          "align-items:center",
          "gap:8px",
          "padding:6px 12px",
          "border-radius:9999px",
          "background:rgba(15,23,42,0.92)",
          "color:#f8fafc",
          "font-family:-apple-system,BlinkMacSystemFont,Inter,sans-serif",
          "font-size:12px",
          "font-weight:500",
          "box-shadow:0 8px 20px rgba(0,0,0,0.35)",
          "border:1px solid rgba(255,255,255,0.16)",
          "pointer-events:none",
          "backdrop-filter:blur(8px)",
        ].join(";");
        document.body.appendChild(pill);
      }
      pill.innerHTML = `<span style="display:inline-flex;align-items:center;padding:2px 8px;border-radius:9999px;background:${roleColor};color:#fff;font-size:10px;font-weight:700;letter-spacing:0.04em;">${roleLabel}</span><span>${stepTitle}</span>`;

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

async function putFileChecked(page, payload) {
  const status = await page.evaluate(async (body) => {
    const r = await fetch("/api/candidate/files", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return r.status;
  }, payload);
  if (status !== 200) {
    throw new Error(`PUT /api/candidate/files failed for ${payload.path} (HTTP ${status})`);
  }
}

async function assembleFinalMedia(clips) {
  await fs.mkdir(DEMO_OUT_DIR, { recursive: true });
  const listPath = path.join(RAW_DIR, "concat.txt");
  const normClips = [];
  for (let i = 0; i < clips.length; i++) {
    const norm = path.join(RAW_DIR, `norm-${String(i).padStart(2, "0")}.mp4`);
    const trimArgs = i === 0 ? ["-ss", "0.5"] : [];
    const res = spawnSync(
      "ffmpeg",
      [
        "-y",
        ...trimArgs,
        "-i",
        clips[i],
        "-vf",
        "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=24",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "22",
        "-pix_fmt",
        "yuv420p",
        "-an",
        norm,
      ],
      { stdio: "inherit" }
    );
    if (res.status !== 0) throw new Error(`ffmpeg normalize failed on clip ${i}`);
    normClips.push(norm);
  }

  await fs.writeFile(
    listPath,
    normClips.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n") + "\n",
    "utf8"
  );

  const mp4Out = path.join(DEMO_OUT_DIR, "ai-interview-studio-demo.mp4");
  const gifOut = path.join(DEMO_OUT_DIR, "ai-interview-studio-demo.gif");
  const palettePath = path.join(RAW_DIR, "palette.png");

  const concatRes = spawnSync(
    "ffmpeg",
    ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", "-movflags", "+faststart", mp4Out],
    { stdio: "inherit" }
  );
  if (concatRes.status !== 0) throw new Error("ffmpeg concat failed");

  const palRes = spawnSync(
    "ffmpeg",
    ["-y", "-i", mp4Out, "-vf", "fps=6,scale=800:-1:flags=lanczos,palettegen=max_colors=128:stats_mode=diff", "-update", "1", "-frames:v", "1", palettePath],
    { stdio: "inherit" }
  );
  if (palRes.status !== 0) throw new Error("ffmpeg palettegen failed");

  const gifRes = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-i",
      mp4Out,
      "-i",
      palettePath,
      "-lavfi",
      "fps=6,scale=800:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle",
      gifOut,
    ],
    { stdio: "inherit" }
  );
  if (gifRes.status !== 0) throw new Error("ffmpeg gif export failed");
  console.log("Exported demo media:", mp4Out, gifOut);
}

async function main() {
  await fs.rm(RAW_DIR, { recursive: true, force: true });
  await fs.mkdir(RAW_DIR, { recursive: true });

  let server = null;
  let browser = null;
  const clips = [];

  try {
    if (!EXTERNAL_BASE_URL) {
      const nextBin = path.join(REPO_ROOT, "node_modules/.bin/next");
      server = spawn(nextBin, ["start", "--port", String(PORT)], {
        cwd: WEB_DIR,
        env: {
          ...process.env,
          SANDBOX_MODE: "local-fallback",
          AIS_ALLOW_TRUSTED_LOCAL_FALLBACK: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      server.stderr.on("data", (d) => process.stderr.write(`[next] ${d}`));
    }
    await waitForServer(`${BASE_URL}/login`);

    browser = await chromium.launch({ headless: true });

    // Pre-authenticate Admin cleanly outside video recording so Clip 1 opens directly on loaded UI
    let adminStorage = null;
    {
      const ctx = await browser.newContext({ viewport: VIEWPORT });
      const page = await ctx.newPage();
      await page.goto(`${BASE_URL}/login`, { waitUntil: "networkidle" });
      await page.getByTestId("quickfill-admin").click();
      await page.getByTestId("login-submit").click();
      await page.waitForURL("**/admin");
      adminStorage = await ctx.storageState();
      await ctx.close();
    }

    // =========================================================================
    // SCENE 1 (~7.5s): ADMIN — Branding, Team, Models & Standardized Catalog
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "01-admin-setup", adminStorage);
      await page.goto(`${BASE_URL}/admin/branding`, { waitUntil: "networkidle" });
      await page.getByTestId("brand-preset-emerald").waitFor({ state: "visible" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "1/7 • Configurable Branding — Custom Logo & Color Presets");
      await pause(900);
      await page.getByTestId("brand-preset-emerald").click();
      await pause(750);
      await page.getByTestId("brand-preset-indigo-studio").click();
      await pause(450);

      await page.goto(`${BASE_URL}/admin/users`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "1/7 • Multi-User Team Accounts — Role & Session Isolation");
      await pause(1100);

      await page.goto(`${BASE_URL}/admin/models`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "1/7 • Configurable AI Models (Ollama, OpenAI, Anthropic, Gemini)");
      await pause(1200);

      await page.goto(`${BASE_URL}/admin/problems`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "2/7 • Standardized Exercise Catalog, JSON Import & Rubric Templates");
      await pause(1500);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 2 (~8s): INTERVIEWER — Create Session & Open Live SSE Console
    // =========================================================================
    let sessionId = "";
    let inviteToken = "";
    let interviewerStorage = null;

    {
      const { ctx, page } = await createRecordedContext(browser, "02-interviewer-create");
      await page.goto(`${BASE_URL}/login`, { waitUntil: "networkidle" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "3/7 • Interviewer Console — Schedule Multi-File Interview");
      await pause(500);
      await page.getByTestId("quickfill-interviewer").click();
      await pause(200);
      await page.getByTestId("login-submit").click();
      await page.waitForURL("**/interviewer");
      await page.getByTestId("open-create-session-modal").waitFor({ state: "visible" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "3/7 • Create Session: GPU Node Health & Remediation Controller");
      await pause(600);

      await page.getByTestId("open-create-session-modal").click();
      await pause(400);
      await humanType(page.getByTestId("create-candidate-name"), "Ada Lovelace", 18);
      await humanType(page.getByTestId("create-candidate-email"), "ada@example.com", 14);

      const problemSelect = page.getByTestId("create-problem-select");
      const pyVal = await problemSelect
        .locator("option", { hasText: "GPU Node Health & Remediation Controller (Python)" })
        .first()
        .getAttribute("value");
      await problemSelect.selectOption(pyVal);
      const codingSelect = page.getByTestId("create-coding-model-select");
      const mockCodingVal = await codingSelect
        .locator("option", { hasText: "Studio Mock Coder" })
        .first()
        .getAttribute("value");
      if (mockCodingVal) await codingSelect.selectOption(mockCodingVal);
      const evalSelect = page.getByTestId("create-evaluator-model-select");
      const mockEvalVal = await evalSelect
        .locator("option", { hasText: "Studio Mock Coder" })
        .first()
        .getAttribute("value");
      if (mockEvalVal) await evalSelect.selectOption(mockEvalVal);
      await pause(600);

      const [createRes] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes("/api/sessions") && r.request().method() === "POST"
        ),
        page.getByTestId("confirm-create-session-btn").click(),
      ]);
      const json = await createRes.json();
      sessionId = json.session.id;
      inviteToken = json.session.inviteToken;

      await page.goto(`${BASE_URL}/interviewer/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("console-session-status").waitFor({ state: "visible" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "3/7 • Live SSE Console Ready — One-Time Candidate Link");
      await pause(1600);

      interviewerStorage = await ctx.storageState();
      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 3 (~15s): CANDIDATE — Lobby -> Fail -> AI Diff Review -> Base Fixes -> Pass 3/3
    // (Keep candidate context ALIVE so Scene 4 receives live SSE Phase 2 reveal!)
    // =========================================================================
    const candLive = await createRecordedContext(browser, "03-candidate-coding");
    const candPage = candLive.page;
    await candPage.goto(`${BASE_URL}/i/${inviteToken}`, { waitUntil: "networkidle" });
    await candPage.getByTestId("consent-checkbox").waitFor({ state: "visible" });
    await attachDemoOverlay(candPage, "CANDIDATE", "#059669", "4/7 • Candidate Lobby — Transparent Recording & AI Consent");
    await pause(1200);
    await candPage.getByTestId("consent-checkbox").check();
    await pause(250);
    await candPage.getByTestId("start-interview-btn").click();
    await candPage.getByTestId("run-tests-btn").waitFor({ state: "visible" });
    // Wait for editor to initialize before showing workspace caption
    await pause(1200);

    await attachDemoOverlay(candPage, "CANDIDATE", "#059669", "4/7 • Run Visible Tests on Starter Repo -> Incidents Failing");
    await candPage.getByTestId("run-tests-btn").click();
    await candPage.locator('[data-testid="test-run-summary"]:has-text("FAILED")').waitFor();
    await pause(1400);

    // Pair with AI Assistant in context of policy.py + Inline Hunk Diff Review
    await attachDemoOverlay(candPage, "CANDIDATE", "#059669", "4/7 • Contextual AI Chat + Apply + Inline Hunk Diff Review");
    await candPage.getByRole("button", { name: "policy.py", exact: true }).first().click();
    await pause(250);
    await humanType(
      candPage.getByTestId("ai-chat-input"),
      "Review policy.py and check why XID 31 cordons healthy nodes",
      10
    );
    await candPage.getByTestId("ai-chat-send").click();
    const applyBtn = candPage.locator('[data-testid^="apply-code-btn-"]').last();
    await applyBtn.waitFor({ state: "visible" });
    await pause(400);
    await applyBtn.click();
    await candPage.getByTestId("ai-hunk-review-bar").waitFor({ state: "visible" });
    await pause(1100);
    await candPage.getByTestId("hunk-keep-all").click();
    await pause(450);

    // Apply BASE-ONLY verified fixes (policy, state_store, blast_radius) — Phase 2 NOT solved yet!
    const baseFixes = [
      { path: "policy.py", content: await readRefFile("gpu-node-health-controller", "policy.py") },
      { path: "state_store.py", content: await readRefFile("gpu-node-health-controller", "state_store.py") },
      { path: "blast_radius.py", content: await readRefFile("gpu-node-health-controller", "blast_radius.py") },
    ];
    for (const f of baseFixes) {
      await putFileChecked(candPage, f);
    }
    // Reload so Monaco displays the actual updated fixed code cleanly!
    await candPage.reload({ waitUntil: "domcontentloaded" });
    await candPage.getByTestId("run-tests-btn").waitFor({ state: "visible" });
    await candPage.getByRole("button", { name: "policy.py", exact: true }).first().click();
    await attachDemoOverlay(candPage, "CANDIDATE", "#059669", "4/7 • Base Fixes Applied in Editor -> Running Visible Tests");
    await pause(800);

    await candPage.getByTestId("run-tests-btn").click();
    await candPage.locator('[data-testid="test-run-summary"]:has-text("PASSED (3/3)")').waitFor();
    await attachDemoOverlay(candPage, "CANDIDATE", "#059669", "4/7 • Visible Test Suite PASSED (3/3) — Ready for Phase 2");
    await pause(1500);

    const candStorage = await candLive.ctx.storageState();
    clips.push(await closeAndGetVideoPath(candLive.ctx, candPage));

    // Keep an active live candidate tab open so Interviewer sees "Candidate Online" and Phase 2 delivers live via SSE
    const liveCandBgCtx = await browser.newContext({ viewport: VIEWPORT, storageState: candStorage });
    const liveCandBgPage = await liveCandBgCtx.newPage();
    await liveCandBgPage.goto(`${BASE_URL}/i/${inviteToken}`, { waitUntil: "domcontentloaded" });
    await liveCandBgPage.getByTestId("run-tests-btn").waitFor({ state: "visible" });

    // =========================================================================
    // SCENE 4A (~6.5s): INTERVIEWER — Live Presence, Countdown Timer, Live Phase 2 Reveal & Note
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "04a-interviewer-live", interviewerStorage);
      await page.goto(`${BASE_URL}/interviewer/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("console-timer").waitFor({ state: "visible" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "5/7 • Live Console: Online Presence, Timer & Phase 2 Reveal");
      await pause(1300);

      await page.getByTestId("reveal-phase-phase-2-flapping").click();
      await liveCandBgPage.getByTestId("revealed-phase-banner").waitFor({ state: "visible", timeout: 15_000 });
      await pause(900);

      await page.getByTestId("console-tab-notes").click();
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "5/7 • Private Timestamped Notes & Full Session Audit Timeline");
      await page
        .getByTestId("interviewer-note-input")
        .fill("Candidate isolated XID 31 cleanly, passed 3/3 base tests; revealing Phase 2 flapping.");
      await pause(250);
      await page.getByTestId("interviewer-note-submit").click();
      await pause(1100);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }
    await liveCandBgCtx.close();

    // =========================================================================
    // SCENE 4B (~6s): CANDIDATE — Phase 2 Revealed -> Implement Phase 2 -> Submit Modal
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "04b-candidate-phase2-submit", candStorage);
      await page.goto(`${BASE_URL}/i/${inviteToken}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("revealed-phase-banner").waitFor({ state: "visible" });
      await page.getByTestId("open-revealed-phase-btn").click();
      await attachDemoOverlay(page, "CANDIDATE", "#059669", "5/7 • Phase 2 Revealed Live via SSE -> Implement Flapping Window");
      await pause(1200);

      await putFileChecked(page, {
        path: "controller.py",
        content: await readRefFile("gpu-node-health-controller", "controller.py"),
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "controller.py", exact: true }).first().waitFor({ state: "visible" });
      await page.getByRole("button", { name: "controller.py", exact: true }).first().click();
      await attachDemoOverlay(page, "CANDIDATE", "#059669", "5/7 • Phase 2 Implemented in controller.py -> Confirm & Submit");
      await pause(900);

      await page.getByTestId("submit-interview-btn").click();
      await page.getByTestId("submit-confirm-modal").waitFor({ state: "visible" });
      await pause(1000);
      await page.getByTestId("confirm-submit-btn").click();
      await page.getByTestId("candidate-submitted-view").waitFor({ state: "visible" });
      await pause(1000);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 5 (~10s): INTERVIEWER — Grounded Auto-Eval (Hidden 7/7), Evidence Jump & Decision
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "05-interviewer-eval", interviewerStorage);
      await page.goto(`${BASE_URL}/interviewer/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
      await page.locator('[data-testid="console-session-status"]:has-text("REVIEWED")').waitFor({
        timeout: 25_000,
      });
      await page.getByTestId("console-tab-evaluation").click();
      await page.locator('[data-testid="eval-hidden-tests"]:has-text("7/7")').waitFor();
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "6/7 • Grounded Auto-Eval (Hidden 7/7) — Click Evidence Citation");
      await pause(1500);

      const fileEvBtn = page.locator('[data-testid="evidence-ref-btn"]:has-text("file:")').first();
      await fileEvBtn.waitFor({ state: "visible" });
      await fileEvBtn.click();
      await pause(1200);
      await page.getByTestId("console-tab-evaluation").click();
      await pause(500);

      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "6/7 • Rubric Calibration Override & Final STRONG_HIRE Lock");
      await page.getByTestId("override-score-ai_collaboration").selectOption("3");
      await page
        .getByTestId("override-note-ai_collaboration")
        .fill("Clear problem framing; calibrated from 4 to 3 to reflect concise prompt verification.");
      await page.getByTestId("decision-select").selectOption("STRONG_HIRE");
      await page
        .getByTestId("interviewer-summary-input")
        .fill("Strong systems instincts: cleanly isolated XID 31 user fault and implemented Phase 2 flapping window.");
      await page
        .getByTestId("decision-rationale-input")
        .fill("Passed 3/3 visible and 7/7 hidden tests with crisp invariant verification.");
      await pause(600);
      await page.getByTestId("submit-decision-btn").click();
      await page.getByTestId("decision-recorded-banner").waitFor({ state: "visible" });
      await attachDemoOverlay(page, "INTERVIEWER", "#0284c7", "6/7 • Decision Locked (STRONG_HIRE) — Ready for HTML/MD/JSON Export");
      await pause(1900);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    // =========================================================================
    // SCENE 6 (~5s): ADMIN — Organization Analytics Dashboard
    // =========================================================================
    {
      const { ctx, page } = await createRecordedContext(browser, "06-admin-analytics", adminStorage);
      await page.goto(`${BASE_URL}/admin`, { waitUntil: "networkidle" });
      await page.getByTestId("kpi-total-sessions").waitFor({ state: "visible" });
      await attachDemoOverlay(page, "ADMIN", "#7c3aed", "7/7 • Admin Analytics — Hire Rate, Hidden Pass %, AI Cost & Delta");
      await pause(2000);
      await page.evaluate(() => window.scrollTo({ top: 340, behavior: "smooth" }));
      await pause(1800);

      clips.push(await closeAndGetVideoPath(ctx, page));
    }

    await fs.writeFile(path.join(RAW_DIR, "clips.json"), JSON.stringify(clips, null, 2));
    await assembleFinalMedia(clips);
  } finally {
    if (browser) await browser.close();
    if (server) server.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
