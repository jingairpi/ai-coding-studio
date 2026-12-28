import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const REPO_ROOT = path.resolve(process.cwd(), "../..");

function readRefFile(exerciseSlug: string, relPath: string): string {
  return fs.readFileSync(
    path.join(REPO_ROOT, "exercises", exerciseSlug, "reference-solution", relPath),
    "utf8"
  );
}

test.describe("AI Interview Studio — Full End-to-End Computer-Use Validation", () => {
  test("1. Admin configures models, rubric templates, JSON exercise import/export, and branding", async ({
    page,
  }) => {
    await page.goto("/login");
    await page.getByTestId("quickfill-admin").click();
    await page.getByTestId("login-submit").click();
    await page.waitForURL("**/admin");

    // Configure a new AI Model Profile
    await page.goto("/admin/models");
    const uniqueModelName = `E2E Mock Profile ${Date.now()}`;
    await page.getByTestId("model-name-input").fill(uniqueModelName);
    await page.getByTestId("model-provider-select").selectOption("MOCK");
    await page.getByTestId("model-id-input").fill("mock-e2e-v2");
    await page.getByTestId("create-model-submit").click();
    await expect(page.getByTestId("models-list")).toContainText(uniqueModelName);

    // Apply a standardized rubric template and create a custom problem
    await page.goto("/admin/problems");
    const uniqueSlug = `e2e-backend-task-${Date.now()}`;
    await page.getByTestId("rubric-template-select").selectOption("backend-systems");
    await page.getByTestId("problem-slug-input").fill(uniqueSlug);
    await page.getByTestId("problem-title-input").fill("E2E Custom Backend Task");
    await page.getByTestId("create-problem-submit").click();
    await expect(page.getByTestId("problems-list")).toContainText("E2E Custom Backend Task");
    await expect(page.getByTestId("problems-list")).toContainText(uniqueSlug);

    // Import an ExercisePackage JSON with rubricRef using Dry-Run Preview -> Commit
    const importSlug = `e2e-imported-${Date.now()}`;
    const importPayload = {
      slug: importSlug,
      title: "E2E Imported Rate Limiter",
      language: "python",
      difficulty: "MEDIUM",
      defaultDurationMin: 40,
      descriptionMd: "# Rate Limiter\nImplement a token bucket limiter.",
      starterFiles: [{ path: "limiter.py", content: "def allow(): return False\n", readOnly: false }],
      visibleTests: [
        {
          path: "tests/test_visible.py",
          content: "import unittest\nfrom limiter import allow\nclass T(unittest.TestCase):\n    def test_a(self): self.assertTrue(allow())\n",
          readOnly: true,
        },
      ],
      hiddenTests: [],
      rubricRef: "algorithms-data-structures",
    };
    await page.getByTestId("tab-import-json").click();
    await page.getByTestId("import-json-textarea").fill(JSON.stringify(importPayload, null, 2));
    await page.getByTestId("import-validate-btn").click();
    await expect(page.getByTestId("import-preview-card")).toContainText("CREATE");
    await page.getByTestId("import-commit-btn").click();
    await expect(page.getByTestId("problems-list")).toContainText("E2E Imported Rate Limiter");

    // Verify Export endpoint returns portable ExercisePackage JSON
    const exportHref = await page.getByTestId(`export-problem-${importSlug}`).getAttribute("href");
    expect(exportHref).toBeTruthy();
    const exportedRes = await page.request.get(exportHref!);
    expect(exportedRes.status()).toBe(200);
    const exportedJson = await exportedRes.json();
    expect(exportedJson.slug).toBe(importSlug);
    expect(exportedJson.rubric).toHaveLength(4);

    // Configure Branding (App Name, Theme Preset) and verify live reflection
    await page.goto("/admin/branding");
    await page.getByTestId("brand-app-name-input").fill("Acme Hiring Studio");
    await page.getByTestId("brand-preset-emerald").click();
    await page.getByTestId("brand-save-btn").click();
    await expect(page.getByTestId("brand-saved-notice")).toBeVisible();
    await expect(page.getByTestId("shell-brand-name")).toHaveText("Acme Hiring Studio");

    // Reset back to default branding cleanly for subsequent tests
    await page.getByTestId("brand-app-name-input").fill("AI Interview Studio");
    await page.getByTestId("brand-preset-indigo-studio").click();
    await page.getByTestId("brand-save-btn").click();
    await expect(page.getByTestId("shell-brand-name")).toHaveText("AI Interview Studio");
  });

  test("2. Multi-File Python Loop: GPU Node Health Controller + Phase 2 + Live SSE + Security + Auto-Eval + Decision", async ({
    browser,
  }) => {
    const interviewerCtx = await browser.newContext();
    const candidateCtx = await browser.newContext();
    const attackerCtx = await browser.newContext();

    const interviewerPage = await interviewerCtx.newPage();
    const candidatePage = await candidateCtx.newPage();
    const attackerPage = await attackerCtx.newPage();

    try {
      // --- A. Interviewer logs in and creates a new Python interview session ---
      await interviewerPage.goto("/login");
      await interviewerPage.getByTestId("quickfill-interviewer").click();
      await interviewerPage.getByTestId("login-submit").click();
      await interviewerPage.waitForURL("**/interviewer");

      await interviewerPage.getByTestId("open-create-session-modal").click();
      await interviewerPage.getByTestId("create-candidate-name").fill("Ada Lovelace");
      await interviewerPage.getByTestId("create-candidate-email").fill("ada@example.com");

      const problemSelect = interviewerPage.getByTestId("create-problem-select");
      const pyOption = await problemSelect
        .locator("option", { hasText: "GPU Node Health & Remediation Controller (Python)" })
        .first()
        .getAttribute("value");
      expect(pyOption).toBeTruthy();
      await problemSelect.selectOption(pyOption!);

      // Explicitly select deterministic Built-in Mock models so local cloud API keys never incur live LLM calls during E2E
      const codingMockVal = await interviewerPage
        .getByTestId("create-coding-model-select")
        .locator("option", { hasText: "Studio Mock Coder" })
        .first()
        .getAttribute("value");
      const evalMockVal = await interviewerPage
        .getByTestId("create-evaluator-model-select")
        .locator("option", { hasText: "Studio Mock Coder" })
        .first()
        .getAttribute("value");
      if (codingMockVal) await interviewerPage.getByTestId("create-coding-model-select").selectOption(codingMockVal);
      if (evalMockVal) await interviewerPage.getByTestId("create-evaluator-model-select").selectOption(evalMockVal);

      const [createRes] = await Promise.all([
        interviewerPage.waitForResponse(
          (r) => r.url().includes("/api/sessions") && r.request().method() === "POST"
        ),
        interviewerPage.getByTestId("confirm-create-session-btn").click(),
      ]);
      expect(createRes.status()).toBe(201);
      const createdJson = await createRes.json();
      const sessionId: string = createdJson.session.id;
      const inviteToken: string = createdJson.session.inviteToken;

      // Open Interviewer Console for live tracking
      await interviewerPage.goto(`/interviewer/sessions/${sessionId}`);
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("SCHEDULED");

      // --- B. Candidate opens invite link, verifies Lobby & Security boundaries ---
      await candidatePage.goto(`/i/${inviteToken}`);
      await expect(candidatePage.getByTestId("consent-checkbox")).toBeVisible();

      // Security check 1: Second unrelated browser cannot hijack an already-bound invite link
      await attackerPage.goto(`/i/${inviteToken}`);
      await expect(attackerPage.getByTestId("candidate-error")).toContainText("already bound");

      // Security check 2: Candidate cannot call Staff/Admin endpoints or read hidden tests/rubric
      const staffProbe = await candidatePage.evaluate(async (sid) => {
        const [sessRes, adminRes, candRes] = await Promise.all([
          fetch(`/api/sessions/${sid}`),
          fetch("/api/admin/analytics"),
          fetch("/api/candidate/session"),
        ]);
        return {
          sessStatus: sessRes.status,
          adminStatus: adminRes.status,
          candBody: await candRes.text(),
        };
      }, sessionId);
      expect(staffProbe.sessStatus).toBe(401);
      expect(staffProbe.adminStatus).toBe(401);
      expect(staffProbe.candBody).not.toContain("TestHiddenNodeHealthInvariants");
      expect(staffProbe.candBody).not.toContain("rubricSnapshot");
      expect(staffProbe.candBody).not.toContain("phase-2-flapping");

      // Start interview
      await candidatePage.getByTestId("consent-checkbox").check();
      await candidatePage.getByTestId("start-interview-btn").click();
      await expect(candidatePage.getByTestId("run-tests-btn")).toBeVisible();
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("ACTIVE");
      await expect(interviewerPage.getByTestId("candidate-presence-badge")).toContainText("Online");

      // --- C. Candidate runs starter tests (FAIL), uses Plan Mode + streaming AI + Inline Diff Keep ---
      await candidatePage.getByTestId("run-tests-btn").click();
      await expect(candidatePage.getByTestId("test-run-summary")).toContainText("FAILED");

      // Single-test execution check
      await candidatePage.getByTestId("run-single-test-0").click();
      await expect(candidatePage.getByTestId("test-run-summary")).toContainText("(0/1)");

      // Command Palette -> Plan Mode check
      await candidatePage.getByTestId("command-palette-trigger").click();
      await expect(candidatePage.getByTestId("command-palette-modal")).toBeVisible();
      await candidatePage.getByTestId("palette-item-toggle-plan").click();
      await expect(candidatePage.getByTestId("plan-mode-toggle")).toContainText("ON");
      await candidatePage.getByTestId("ai-chat-input").fill("Outline a plan for INC-401..404");
      await candidatePage.getByTestId("ai-chat-send").click();
      await expect(candidatePage.getByTestId("ai-chat-feed")).toContainText("Implementation Plan");
      await candidatePage.getByTestId("plan-mode-toggle").click();

      // Streaming AI assistant + Apply + Inline Hunk Diff Review (Keep All)
      await candidatePage.getByRole("button", { name: "policy.py", exact: true }).first().click();
      await candidatePage
        .getByTestId("ai-chat-input")
        .fill("Review policy.py and suggest how to separate user-fault XID 31 from fatal hardware XIDs");
      await candidatePage.getByTestId("ai-chat-send").click();
      const applyBtn = candidatePage.locator('[data-testid^="apply-code-btn-"]').last();
      await expect(applyBtn).toBeVisible();
      await applyBtn.click();
      await expect(candidatePage.getByTestId("ai-hunk-review-bar")).toBeVisible();
      await expect(candidatePage.getByTestId("undo-apply-btn")).toBeVisible();
      await candidatePage.getByTestId("hunk-keep-all").click();
      await expect(candidatePage.getByTestId("undo-apply-btn")).toHaveCount(0);

      // Apply base-only fixes FIRST (before Phase 2 is revealed!) across policy, state_store, blast_radius
      const pyBaseFiles = [
        { path: "policy.py", content: readRefFile("gpu-node-health-controller", "policy.py") },
        { path: "state_store.py", content: readRefFile("gpu-node-health-controller", "state_store.py") },
        { path: "blast_radius.py", content: readRefFile("gpu-node-health-controller", "blast_radius.py") },
      ];
      for (const file of pyBaseFiles) {
        const putRes = await candidatePage.evaluate(async (payload) => {
          const r = await fetch("/api/candidate/files", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          return r.status;
        }, file);
        expect(putRes).toBe(200);
      }

      // Re-run visible tests -> should now PASS 3/3!
      await candidatePage.getByTestId("run-tests-btn").click();
      await expect(candidatePage.getByTestId("test-run-summary")).toContainText("PASSED (3/3)");

      // --- D. Interviewer sees live updates, reveals hidden Phase 2 files, sends Follow-Up + Private Note ---
      await expect(interviewerPage.getByTestId("console-ai-transcript")).toContainText("Applied ×1");
      await expect(interviewerPage.getByTestId("console-runs-list")).toContainText("3/3 passed");

      // Reveal Hidden Phase 2 -> activates Phase 2 hidden tests + Phase 2 rubric dimension
      await interviewerPage.getByTestId("reveal-phase-phase-2-flapping").click();
      await expect(candidatePage.getByTestId("revealed-phase-banner")).toContainText("Phase 2");
      await candidatePage.getByTestId("open-revealed-phase-btn").click();

      // Candidate implements controller.py (INC-404 + Phase 2 flapping) AFTER Phase 2 is revealed
      const phase2PutStatus = await candidatePage.evaluate(async (payload) => {
        const r = await fetch("/api/candidate/files", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        return r.status;
      }, { path: "controller.py", content: readRefFile("gpu-node-health-controller", "controller.py") });
      expect(phase2PutStatus).toBe(200);

      await interviewerPage
        .getByTestId("followup-input")
        .fill("Phase 2: Add flapping suppression when IB_LINK_FLAP occurs >= 3 times within 10 minutes.");
      await interviewerPage.getByTestId("followup-send-btn").click();

      await expect(candidatePage.getByTestId("followup-banner")).toContainText("flapping suppression");

      await interviewerPage.getByTestId("console-tab-notes").click();
      await interviewerPage
        .getByTestId("interviewer-note-input")
        .fill("Candidate traced all 4 INC tickets cleanly across policy, state_store, blast_radius, and controller.");
      await interviewerPage.getByTestId("interviewer-note-submit").click();
      await expect(interviewerPage.getByTestId("interviewer-notes-list")).toContainText("all 4 INC tickets");

      // --- E. Candidate reloads page (persistence check), sees submit confirmation modal, and submits ---
      await candidatePage.reload();
      await expect(candidatePage.getByTestId("submit-interview-btn")).toBeVisible();
      await candidatePage.getByTestId("submit-interview-btn").click();
      await expect(candidatePage.getByTestId("submit-confirm-modal")).toBeVisible();
      await candidatePage.getByTestId("confirm-submit-btn").click();
      await expect(candidatePage.getByTestId("candidate-submitted-view")).toBeVisible();

      // --- F. Grounded Auto-Evaluation runs hidden tests (7/7 including Phase 2) -> Evidence Jump -> Decide ---
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("REVIEWED", {
        timeout: 20_000,
      });

      await interviewerPage.getByTestId("console-tab-evaluation").click();
      await expect(interviewerPage.getByTestId("eval-hidden-tests")).toHaveText("7/7");
      await expect(interviewerPage.getByTestId("eval-visible-tests")).toHaveText("3/3");
      await expect(interviewerPage.getByTestId("eval-ai-summary")).toContainText("100% hidden");
      await expect(interviewerPage.getByTestId("eval-debrief-questions")).toBeVisible();

      // Verify clickable evidence citation deep-link jump -> Live Replay view & feedback banner
      const firstEvidenceBtn = interviewerPage.getByTestId("evidence-ref-btn").first();
      await expect(firstEvidenceBtn).toBeVisible();
      const firstRefText = (await firstEvidenceBtn.textContent())?.replace("↗", "").trim() ?? "";
      await firstEvidenceBtn.click();
      await expect(interviewerPage.getByTestId("console-code-viewer")).toBeVisible();
      await expect(interviewerPage.locator("body")).toContainText(`Jumped to evidence ${firstRefText}`);
      await interviewerPage.getByTestId("console-tab-evaluation").click();

      await interviewerPage.getByTestId("override-score-ai_collaboration").selectOption("4");
      await interviewerPage.getByTestId("decision-select").selectOption("STRONG_HIRE");
      await interviewerPage
        .getByTestId("interviewer-summary-input")
        .fill("Strong systems instincts: cleanly separated XID 31 user fault from fatal hardware XIDs.");
      await interviewerPage
        .getByTestId("decision-rationale-input")
        .fill("Preserved blast-radius, stale-heartbeat, ticket-idempotency, and Phase 2 flap-window invariants.");
      await interviewerPage.getByTestId("submit-decision-btn").click();

      await expect(interviewerPage.getByTestId("decision-recorded-banner")).toContainText("STRONG_HIRE");
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("DECIDED");

      // Verify Artifacts Export (HTML viewer, MD & JSON)
      const exportCheck = await interviewerPage.evaluate(async (sid) => {
        const [htmlRes, mdRes, jsonRes] = await Promise.all([
          fetch(`/api/sessions/${sid}/export?format=html`),
          fetch(`/api/sessions/${sid}/export?format=md`),
          fetch(`/api/sessions/${sid}/export?format=json`),
        ]);
        return {
          htmlStatus: htmlRes.status,
          htmlText: await htmlRes.text(),
          mdStatus: mdRes.status,
          mdText: await mdRes.text(),
          jsonStatus: jsonRes.status,
          jsonData: await jsonRes.json(),
        };
      }, sessionId);
      expect(exportCheck.htmlStatus).toBe(200);
      expect(exportCheck.htmlText).toContain("Offline Interview Review Packet");
      expect(exportCheck.htmlText).toContain("Recommended Debrief Questions");
      expect(exportCheck.mdStatus).toBe(200);
      expect(exportCheck.mdText).toContain("Ada Lovelace");
      expect(exportCheck.mdText).toContain("STRONG_HIRE");
      expect(exportCheck.jsonStatus).toBe(200);
      expect(exportCheck.jsonData.evaluation.decision).toBe("STRONG_HIRE");

      // --- G. Admin Dashboard reflects persisted metrics ---
      const adminCtx = await browser.newContext();
      const adminPage = await adminCtx.newPage();
      await adminPage.goto("/login");
      await adminPage.getByTestId("quickfill-admin").click();
      await adminPage.getByTestId("login-submit").click();
      await adminPage.waitForURL("**/admin");

      await expect(adminPage.getByTestId("kpi-total-sessions")).not.toHaveText("0");
      await expect(adminPage.locator("body")).toContainText(
        "GPU Node Health & Remediation Controller (Python)"
      );
      await adminCtx.close();
    } finally {
      await interviewerCtx.close();
      await candidateCtx.close();
      await attackerCtx.close();
    }
  });

  test("3. Multi-File TypeScript Loop: GPU Per-Second Metering & SLA Billing Engine", async ({
    browser,
  }) => {
    const staffCtx = await browser.newContext();
    const candCtx = await browser.newContext();
    const staffPage = await staffCtx.newPage();
    const candPage = await candCtx.newPage();

    try {
      await staffPage.goto("/login");
      await staffPage.getByTestId("quickfill-interviewer").click();
      await staffPage.getByTestId("login-submit").click();
      await staffPage.waitForURL("**/interviewer");

      await staffPage.getByTestId("open-create-session-modal").click();
      await staffPage.getByTestId("create-candidate-name").fill("Grace Hopper");
      await staffPage.getByTestId("create-candidate-email").fill("grace@example.com");

      const problemSelect = staffPage.getByTestId("create-problem-select");
      const tsOption = await problemSelect
        .locator("option", { hasText: "GPU Per-Second Metering & SLA Billing Engine (TypeScript)" })
        .first()
        .getAttribute("value");
      expect(tsOption).toBeTruthy();
      await problemSelect.selectOption(tsOption!);

      const codingMockVal = await staffPage
        .getByTestId("create-coding-model-select")
        .locator("option", { hasText: "Studio Mock Coder" })
        .first()
        .getAttribute("value");
      const evalMockVal = await staffPage
        .getByTestId("create-evaluator-model-select")
        .locator("option", { hasText: "Studio Mock Coder" })
        .first()
        .getAttribute("value");
      if (codingMockVal) await staffPage.getByTestId("create-coding-model-select").selectOption(codingMockVal);
      if (evalMockVal) await staffPage.getByTestId("create-evaluator-model-select").selectOption(evalMockVal);

      const [createRes] = await Promise.all([
        staffPage.waitForResponse(
          (r) => r.url().includes("/api/sessions") && r.request().method() === "POST"
        ),
        staffPage.getByTestId("confirm-create-session-btn").click(),
      ]);
      const { session } = await createRes.json();

      await candPage.goto(`/i/${session.inviteToken}`);
      await candPage.getByTestId("consent-checkbox").check();
      await candPage.getByTestId("start-interview-btn").click();

      // Starter TS code fails visible tests
      await candPage.getByTestId("run-tests-btn").click();
      await expect(candPage.getByTestId("test-run-summary")).toContainText("FAILED");

      const tsRefFiles = [
        { path: "src/pricing.ts", content: readRefFile("gpu-billing-engine", "src/pricing.ts") },
        { path: "src/sla_credit.ts", content: readRefFile("gpu-billing-engine", "src/sla_credit.ts") },
        { path: "src/metering.ts", content: readRefFile("gpu-billing-engine", "src/metering.ts") },
        { path: "src/billing_service.ts", content: readRefFile("gpu-billing-engine", "src/billing_service.ts") },
      ];
      for (const file of tsRefFiles) {
        const status = await candPage.evaluate(async (payload) => {
          const r = await fetch("/api/candidate/files", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          return r.status;
        }, file);
        expect(status).toBe(200);
      }

      await candPage.getByTestId("run-tests-btn").click();
      await expect(candPage.getByTestId("test-run-summary")).toContainText("PASSED (3/3)");

      await candPage.getByTestId("submit-interview-btn").click();
      await expect(candPage.getByTestId("submit-confirm-modal")).toBeVisible();
      await candPage.getByTestId("confirm-submit-btn").click();
      await expect(candPage.getByTestId("candidate-submitted-view")).toBeVisible();

      await staffPage.goto(`/interviewer/sessions/${session.id}`);
      await expect(staffPage.getByTestId("console-session-status")).toHaveText("REVIEWED", {
        timeout: 20_000,
      });
      await staffPage.getByTestId("console-tab-evaluation").click();
      await expect(staffPage.getByTestId("eval-hidden-tests")).toHaveText("3/3");
      await expect(staffPage.getByTestId("eval-visible-tests")).toHaveText("3/3");
    } finally {
      await staffCtx.close();
      await candCtx.close();
    }
  });

  test("4. Multi-User Team Accounts, Concurrent Multi-Session Isolation, and /api/health Probe", async ({
    browser,
  }) => {
    const adminCtx = await browser.newContext();
    const int1Ctx = await browser.newContext();
    const int2Ctx = await browser.newContext();
    const cand1Ctx = await browser.newContext();
    const cand2Ctx = await browser.newContext();

    const adminPage = await adminCtx.newPage();
    const int1Page = await int1Ctx.newPage();
    const int2Page = await int2Ctx.newPage();
    const cand1Page = await cand1Ctx.newPage();
    const cand2Page = await cand2Ctx.newPage();

    try {
      // 1. Verify Kubernetes /api/health probe
      const healthRes = await adminPage.request.get("/api/health");
      expect(healthRes.status()).toBe(200);
      const healthJson = await healthRes.json();
      expect(healthJson.status).toBe("ok");
      expect(healthJson.db).toBe("ok");

      // 2. Admin logs in and creates a second interviewer account via /admin/users
      await adminPage.goto("/login");
      await adminPage.getByTestId("quickfill-admin").click();
      await adminPage.getByTestId("login-submit").click();
      await adminPage.waitForURL("**/admin");

      await adminPage.goto("/admin/users");
      const uniqueEmail = `interviewer2-${Date.now()}@studio.local`;
      await adminPage.getByTestId("user-name-input").fill("Jordan Staff");
      await adminPage.getByTestId("user-email-input").fill(uniqueEmail);
      await adminPage.getByTestId("user-role-select").selectOption("INTERVIEWER");
      await adminPage.getByTestId("user-password-input").fill("Interviewer2Pass!");
      await adminPage.getByTestId("create-user-submit").click();
      await expect(adminPage.getByTestId("users-list")).toContainText(uniqueEmail);

      // 3. Two interviewers log in simultaneously
      await int1Page.goto("/login");
      await int1Page.getByTestId("quickfill-interviewer").click();
      await int1Page.getByTestId("login-submit").click();
      await int1Page.waitForURL("**/interviewer");

      await int2Page.goto("/login");
      await int2Page.locator('input[type="email"]').fill(uniqueEmail);
      await int2Page.locator('input[type="password"]').fill("Interviewer2Pass!");
      await int2Page.getByTestId("login-submit").click();
      await int2Page.waitForURL("**/interviewer");

      // 4. Both interviewers create concurrent sessions for two distinct candidates
      const createSessionFor = async (page: typeof int1Page, candidateName: string, email: string) => {
        await page.getByTestId("open-create-session-modal").click();
        await page.getByTestId("create-candidate-name").fill(candidateName);
        await page.getByTestId("create-candidate-email").fill(email);
        const codingMockVal = await page
          .getByTestId("create-coding-model-select")
          .locator("option", { hasText: "Studio Mock Coder" })
          .first()
          .getAttribute("value");
        const evalMockVal = await page
          .getByTestId("create-evaluator-model-select")
          .locator("option", { hasText: "Studio Mock Coder" })
          .first()
          .getAttribute("value");
        if (codingMockVal) await page.getByTestId("create-coding-model-select").selectOption(codingMockVal);
        if (evalMockVal) await page.getByTestId("create-evaluator-model-select").selectOption(evalMockVal);
        const [res] = await Promise.all([
          page.waitForResponse(
            (r) => r.url().includes("/api/sessions") && r.request().method() === "POST"
          ),
          page.getByTestId("confirm-create-session-btn").click(),
        ]);
        expect(res.status()).toBe(201);
        const body = await res.json();
        return body.session as { id: string; inviteToken: string };
      };

      const [s1, s2] = await Promise.all([
        createSessionFor(int1Page, "Concurrent Candidate A", "cand-a@example.com"),
        createSessionFor(int2Page, "Concurrent Candidate B", "cand-b@example.com"),
      ]);
      expect(s1.id).not.toBe(s2.id);

      // 5. Verify strict cross-interviewer object-level isolation (403 on other's session)
      const isolationProbe = await int2Page.evaluate(async (otherSessionId) => {
        const [getRes, listRes] = await Promise.all([
          fetch(`/api/sessions/${otherSessionId}`),
          fetch("/api/sessions"),
        ]);
        const listJson = await listRes.json();
        return {
          otherGetStatus: getRes.status,
          ownSessionIds: (listJson.sessions as Array<{ id: string }>).map((s) => s.id),
        };
      }, s1.id);
      expect(isolationProbe.otherGetStatus).toBe(403);
      expect(isolationProbe.ownSessionIds).toContain(s2.id);
      expect(isolationProbe.ownSessionIds).not.toContain(s1.id);

      // 6. Both candidates start & run tests concurrently with zero interference
      await Promise.all([
        (async () => {
          await cand1Page.goto(`/i/${s1.inviteToken}`);
          await cand1Page.getByTestId("consent-checkbox").check();
          await cand1Page.getByTestId("start-interview-btn").click();
          await expect(cand1Page.getByTestId("run-tests-btn")).toBeVisible();
          await cand1Page.getByTestId("run-tests-btn").click();
          await expect(cand1Page.getByTestId("test-run-summary")).toBeVisible();
        })(),
        (async () => {
          await cand2Page.goto(`/i/${s2.inviteToken}`);
          await cand2Page.getByTestId("consent-checkbox").check();
          await cand2Page.getByTestId("start-interview-btn").click();
          await expect(cand2Page.getByTestId("run-tests-btn")).toBeVisible();
          await cand2Page.getByTestId("run-tests-btn").click();
          await expect(cand2Page.getByTestId("test-run-summary")).toBeVisible();
        })(),
      ]);

      // 7. Verify Admin sees BOTH concurrent sessions globally
      const adminSessions = await adminPage.evaluate(async () => {
        const res = await fetch("/api/sessions");
        const d = await res.json();
        return (d.sessions as Array<{ id: string }>).map((s) => s.id);
      });
      expect(adminSessions).toContain(s1.id);
      expect(adminSessions).toContain(s2.id);
    } finally {
      await adminCtx.close();
      await int1Ctx.close();
      await int2Ctx.close();
      await cand1Ctx.close();
      await cand2Ctx.close();
    }
  });
});
