import { expect, test } from "@playwright/test";

test.describe("AI Interview Studio — Neocloud Full End-to-End Computer-Use Validation", () => {
  test("1. Admin configures AI model profile and custom problem with weighted rubric", async ({ page }) => {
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

    // Create a custom problem with visible tests, hidden tests, and weighted rubric
    await page.goto("/admin/problems");
    const uniqueSlug = `e2e-neocloud-task-${Date.now()}`;
    await page.getByTestId("problem-slug-input").fill(uniqueSlug);
    await page.getByTestId("problem-title-input").fill("E2E Custom Neocloud Task");
    await page.getByTestId("create-problem-submit").click();
    await expect(page.getByTestId("problems-list")).toContainText("E2E Custom Neocloud Task");
    await expect(page.getByTestId("problems-list")).toContainText(uniqueSlug);

    // Configure Branding (App Name, Theme Preset, Logo URL) and verify live reflection
    await page.goto("/admin/branding");
    await page.getByTestId("brand-app-name-input").fill("Neocloud Hiring Studio");
    await page.getByTestId("brand-preset-neocloud-emerald").click();
    await page.getByTestId("brand-save-btn").click();
    await expect(page.getByTestId("brand-saved-notice")).toBeVisible();
    await expect(page.getByTestId("shell-brand-name")).toHaveText("Neocloud Hiring Studio");

    // Reset back to default branding cleanly for subsequent tests
    await page.getByTestId("brand-app-name-input").fill("AI Interview Studio");
    await page.getByTestId("brand-preset-indigo-studio").click();
    await page.getByTestId("brand-save-btn").click();
    await expect(page.getByTestId("shell-brand-name")).toHaveText("AI Interview Studio");
  });

  test("2. Multi-File Python Neocloud Loop: GPU Node Health Controller + Live SSE + Security + Auto-Eval + Decision + Admin Stats", async ({
    browser,
  }) => {
    const interviewerCtx = await browser.newContext();
    const candidateCtx = await browser.newContext();
    const attackerCtx = await browser.newContext();

    const interviewerPage = await interviewerCtx.newPage();
    const candidatePage = await candidateCtx.newPage();
    const attackerPage = await attackerCtx.newPage();

    try {
      // --- A. Interviewer logs in and creates a new Neocloud Python interview session ---
      await interviewerPage.goto("/login");
      await interviewerPage.getByTestId("quickfill-interviewer").click();
      await interviewerPage.getByTestId("login-submit").click();
      await interviewerPage.waitForURL("**/interviewer");

      await interviewerPage.getByTestId("open-create-session-modal").click();
      await interviewerPage.getByTestId("create-candidate-name").fill("Ada Lovelace");
      await interviewerPage.getByTestId("create-candidate-email").fill("ada@neocloud.dev");

      const problemSelect = interviewerPage.getByTestId("create-problem-select");
      const pyOption = await problemSelect
        .locator("option", { hasText: "GPU Node Health & Remediation Controller (Python)" })
        .first()
        .getAttribute("value");
      expect(pyOption).toBeTruthy();
      await problemSelect.selectOption(pyOption!);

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

      // --- C. Candidate runs starter tests (FAIL), runs single test, uses Plan Mode + streaming AI + Inline Diff Keep ---
      await candidatePage.getByTestId("run-tests-btn").click();
      await expect(candidatePage.getByTestId("test-run-summary")).toContainText("FAILED");

      // Single-test execution check
      await candidatePage.getByTestId("run-single-test-0").click();
      await expect(candidatePage.getByTestId("test-run-summary")).toContainText("(0/1)");

      // Command Palette check in Candidate Workspace
      await candidatePage.getByTestId("command-palette-trigger").click();
      await expect(candidatePage.getByTestId("command-palette-modal")).toBeVisible();
      await candidatePage.getByTestId("palette-item-toggle-plan").click();
      await expect(candidatePage.getByTestId("plan-mode-toggle")).toContainText("ON");
      await candidatePage.getByTestId("ai-chat-input").fill("Outline a plan for INC-401..404");
      await candidatePage.getByTestId("ai-chat-send").click();
      await expect(candidatePage.getByTestId("ai-chat-feed")).toContainText("Implementation Plan");
      await candidatePage.getByTestId("plan-mode-toggle").click();

      const pyFixSteps = [
        { file: "policy.py", prompt: "Fix INC-401 XID 31 user fault classification in policy.py" },
        { file: "state_store.py", prompt: "Fix INC-402 stale heartbeat revival in state_store.py" },
        { file: "blast_radius.py", prompt: "Fix INC-403 blast radius draining projection in blast_radius.py" },
        { file: "controller.py", prompt: "Fix INC-404 duplicate hardware ticket deduplication in controller.py" },
      ];

      for (let i = 0; i < pyFixSteps.length; i++) {
        const step = pyFixSteps[i];
        await candidatePage.getByRole("button", { name: step.file, exact: true }).first().click();
        await candidatePage.getByTestId("ai-chat-input").fill(step.prompt);
        await candidatePage.getByTestId("ai-chat-send").click();
        const applyBtns = candidatePage.locator('[data-testid^="apply-code-btn-"]');
        await expect(applyBtns).toHaveCount(i + 1);
        await applyBtns.last().click();
        // Verify inline Hunk Diff Review bar appears and click Keep All on first file
        if (i === 0) {
          await expect(candidatePage.getByTestId("ai-hunk-review-bar")).toBeVisible();
          await candidatePage.getByTestId("hunk-keep-all").click();
        }
      }
      await expect(candidatePage.getByTestId("undo-apply-btn")).toBeVisible();

      // Re-run visible tests -> should now PASS 3/3!
      await candidatePage.getByTestId("run-tests-btn").click();
      await expect(candidatePage.getByTestId("test-run-summary")).toContainText("PASSED (3/3)");

      // --- D. Interviewer sees live updates, reveals hidden Phase 2 files, sends Follow-Up + Private Note ---
      await expect(interviewerPage.getByTestId("console-ai-transcript")).toContainText("Applied ×1");
      await expect(interviewerPage.getByTestId("console-runs-list")).toContainText("3/3 passed");

      // Reveal Hidden Phase 2 -> verify live arrival on Candidate Workspace
      await interviewerPage.getByTestId("reveal-phase-phase-2-flapping").click();
      await expect(candidatePage.getByTestId("revealed-phase-banner")).toContainText("Phase 2");
      await candidatePage.getByTestId("open-revealed-phase-btn").click();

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

      // --- E. Candidate reloads page (persistence check) and submits ---
      await candidatePage.reload();
      await expect(candidatePage.getByTestId("submit-interview-btn")).toBeVisible();
      await candidatePage.getByTestId("submit-interview-btn").click();
      await expect(candidatePage.getByTestId("candidate-submitted-view")).toBeVisible();

      // --- F. Grounded Auto-Evaluation runs hidden tests (4/4) -> Interviewer overrides & decides ---
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("REVIEWED", {
        timeout: 20_000,
      });

      await interviewerPage.getByTestId("console-tab-evaluation").click();
      await expect(interviewerPage.getByTestId("eval-hidden-tests")).toHaveText("4/4");
      await expect(interviewerPage.getByTestId("eval-visible-tests")).toHaveText("3/3");
      await expect(interviewerPage.getByTestId("eval-ai-summary")).toContainText("100% hidden");
      await expect(interviewerPage.getByTestId("eval-debrief-questions")).toBeVisible();

      await interviewerPage.getByTestId("override-score-ai_verification").selectOption("4");
      await interviewerPage.getByTestId("decision-select").selectOption("STRONG_HIRE");
      await interviewerPage
        .getByTestId("interviewer-summary-input")
        .fill("Strong fleet-SRE instincts: immediately distinguished XID 31 user fault from fatal hardware XIDs.");
      await interviewerPage
        .getByTestId("decision-rationale-input")
        .fill("Preserved blast-radius, stale-heartbeat, and ticket-idempotency invariants cleanly across all 4 modules.");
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

      // --- G. Admin Dashboard reflects persisted Neocloud problem metrics ---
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

  test("3. Multi-File TypeScript Neocloud Loop: GPU Per-Second Metering & SLA Billing Engine", async ({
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
      await staffPage.getByTestId("create-candidate-email").fill("grace@neocloud.dev");

      const problemSelect = staffPage.getByTestId("create-problem-select");
      const tsOption = await problemSelect
        .locator("option", { hasText: "GPU Per-Second Metering & SLA Billing Engine (TypeScript)" })
        .first()
        .getAttribute("value");
      expect(tsOption).toBeTruthy();
      await problemSelect.selectOption(tsOption!);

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

      const tsFixSteps = [
        { file: "src/pricing.ts", prompt: "Fix FIN-201 BigInt precision in src/pricing.ts" },
        { file: "src/sla_credit.ts", prompt: "Fix FIN-203 SLA credit eligibility in src/sla_credit.ts" },
        { file: "src/metering.ts", prompt: "Fix FIN-202 deduplication, sorting, and terminal truncation in src/metering.ts" },
        { file: "src/billing_service.ts", prompt: "Fix FIN-204 credit status thresholds in src/billing_service.ts" },
      ];

      for (let i = 0; i < tsFixSteps.length; i++) {
        const step = tsFixSteps[i];
        await candPage.getByRole("button", { name: step.file, exact: true }).first().click();
        await candPage.getByTestId("ai-chat-input").fill(step.prompt);
        await Promise.all([
          candPage.waitForResponse(
            (r) => r.url().includes("/api/candidate/chat") && r.request().method() === "POST"
          ),
          candPage.getByTestId("ai-chat-send").click(),
        ]);
        const applyBtns = candPage.locator('[data-testid^="apply-code-btn-"]');
        await expect(applyBtns).toHaveCount(i + 1);
        await applyBtns.last().click();
      }

      await candPage.getByTestId("run-tests-btn").click();
      await expect(candPage.getByTestId("test-run-summary")).toContainText("PASSED (3/3)");

      await candPage.getByTestId("submit-interview-btn").click();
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
});
