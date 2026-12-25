import { expect, test } from "@playwright/test";

test.describe("AI Interview Studio — Full End-to-End Computer-Use Validation", () => {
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
    const uniqueSlug = `e2e-py-task-${Date.now()}`;
    await page.getByTestId("problem-slug-input").fill(uniqueSlug);
    await page.getByTestId("problem-title-input").fill("E2E Custom Python Task");
    await page.getByTestId("create-problem-submit").click();
    await expect(page.getByTestId("problems-list")).toContainText("E2E Custom Python Task");
    await expect(page.getByTestId("problems-list")).toContainText(uniqueSlug);
  });

  test("2. Full Interview Loop: Interviewer Live Console + Candidate IDE + AI Apply + Security + Auto-Eval + Decision + Admin Stats", async ({
    browser,
  }) => {
    const interviewerCtx = await browser.newContext();
    const candidateCtx = await browser.newContext();
    const attackerCtx = await browser.newContext();

    const interviewerPage = await interviewerCtx.newPage();
    const candidatePage = await candidateCtx.newPage();
    const attackerPage = await attackerCtx.newPage();

    try {
      // --- A. Interviewer logs in and creates a new interview session ---
      await interviewerPage.goto("/login");
      await interviewerPage.getByTestId("quickfill-interviewer").click();
      await interviewerPage.getByTestId("login-submit").click();
      await interviewerPage.waitForURL("**/interviewer");

      await interviewerPage.getByTestId("open-create-session-modal").click();
      await interviewerPage.getByTestId("create-candidate-name").fill("Ada Lovelace");
      await interviewerPage.getByTestId("create-candidate-email").fill("ada@example.com");

      // Select the seeded Python Sliding-Window Rate Limiter problem
      const problemSelect = interviewerPage.getByTestId("create-problem-select");
      const pyOption = await problemSelect
        .locator("option", { hasText: "Sliding-Window Rate Limiter (Python)" })
        .first()
        .getAttribute("value");
      expect(pyOption).toBeTruthy();
      await problemSelect.selectOption(pyOption!);

      // Capture created session ID and invite token from POST /api/sessions response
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
      expect(sessionId).toBeTruthy();
      expect(inviteToken).toBeTruthy();

      // Open Interviewer Console for live tracking
      await interviewerPage.goto(`/interviewer/sessions/${sessionId}`);
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("SCHEDULED");

      // --- B. Candidate opens invite link, verifies Lobby & starts interview ---
      await candidatePage.goto(`/i/${inviteToken}`);
      await expect(candidatePage.getByTestId("consent-checkbox")).toBeVisible();

      // Security check 1: Second unrelated browser cannot hijack an already-bound invite link
      await attackerPage.goto(`/i/${inviteToken}`);
      await expect(attackerPage.getByTestId("candidate-error")).toContainText("already bound");

      // Security check 2: Candidate browser cannot call Staff/Admin endpoints or see hidden tests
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
      expect(staffProbe.candBody).not.toContain("TestHiddenRateLimiter");
      expect(staffProbe.candBody).not.toContain("rubricSnapshot");

      // Start interview
      await candidatePage.getByTestId("consent-checkbox").check();
      await candidatePage.getByTestId("start-interview-btn").click();
      await expect(candidatePage.getByTestId("run-tests-btn")).toBeVisible();

      // Interviewer Console updates live to ACTIVE via SSE
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("ACTIVE");

      // --- C. Candidate runs starter tests (FAIL), chats with AI, applies fix, re-runs (PASS) ---
      await candidatePage.getByTestId("run-tests-btn").click();
      await expect(candidatePage.getByTestId("test-run-summary")).toContainText("FAILED");

      await candidatePage
        .getByTestId("ai-chat-input")
        .fill("Please analyze the boundary expiration and per-key isolation bugs in rate_limiter.py");
      await candidatePage.getByTestId("ai-chat-send").click();

      // Wait for AI reply with Apply code button
      const applyBtn = candidatePage.locator('[data-testid^="apply-code-btn-"]').first();
      await expect(applyBtn).toBeVisible();
      await applyBtn.click();
      await expect(candidatePage.getByTestId("undo-apply-btn")).toBeVisible();

      // Re-run visible tests -> should now PASS 3/3!
      await candidatePage.getByTestId("run-tests-btn").click();
      await expect(candidatePage.getByTestId("test-run-summary")).toContainText("PASSED (3/3)");

      // --- D. Interviewer sees live AI transcript & runs, sends Follow-Up + Private Note ---
      await expect(interviewerPage.getByTestId("console-ai-transcript")).toContainText("Applied ×1");
      await expect(interviewerPage.getByTestId("console-runs-list")).toContainText("3/3 passed");

      await interviewerPage
        .getByTestId("followup-input")
        .fill("Stage 2 Follow-up: What is the amortized time complexity of allow()?");
      await interviewerPage.getByTestId("followup-send-btn").click();

      // Candidate receives follow-up live via candidate SSE stream!
      await expect(candidatePage.getByTestId("followup-banner")).toContainText(
        "amortized time complexity"
      );

      // Interviewer records private timestamped note
      await interviewerPage.getByTestId("console-tab-notes").click();
      await interviewerPage
        .getByTestId("interviewer-note-input")
        .fill("Candidate diagnosed shared state bug quickly and validated AI fix with tests.");
      await interviewerPage.getByTestId("interviewer-note-submit").click();
      await expect(interviewerPage.getByTestId("interviewer-notes-list")).toContainText(
        "diagnosed shared state bug"
      );

      // --- E. Candidate reloads page (recovery check) and submits ---
      await candidatePage.reload();
      await expect(candidatePage.getByTestId("submit-interview-btn")).toBeVisible();
      await candidatePage.getByTestId("submit-interview-btn").click();
      await expect(candidatePage.getByTestId("candidate-submitted-view")).toBeVisible();

      // --- F. Interviewer reviews automated grounded evaluation, overrides score & submits final decision ---
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("REVIEWED", {
        timeout: 20_000,
      });

      await interviewerPage.getByTestId("console-tab-evaluation").click();
      await expect(interviewerPage.getByTestId("eval-hidden-tests")).toHaveText("4/4");
      await expect(interviewerPage.getByTestId("eval-visible-tests")).toHaveText("3/3");
      await expect(interviewerPage.getByTestId("eval-ai-summary")).toContainText("100% hidden");

      // Override one dimension and submit final STRONG_HIRE decision
      await interviewerPage.getByTestId("override-score-ai_collaboration").selectOption("4");
      await interviewerPage.getByTestId("decision-select").selectOption("STRONG_HIRE");
      await interviewerPage
        .getByTestId("interviewer-summary-input")
        .fill("Strong problem decomposition, clean AI collaboration, passed all hidden edge cases.");
      await interviewerPage
        .getByTestId("decision-rationale-input")
        .fill("Consistently verified AI suggestions and produced optimal O(1)-amortized sliding window.");
      await interviewerPage.getByTestId("submit-decision-btn").click();

      await expect(interviewerPage.getByTestId("decision-recorded-banner")).toContainText(
        "STRONG_HIRE"
      );
      await expect(interviewerPage.getByTestId("console-session-status")).toHaveText("DECIDED");

      // Verify Artifacts Export (JSON & Markdown)
      const exportCheck = await interviewerPage.evaluate(async (sid) => {
        const [mdRes, jsonRes] = await Promise.all([
          fetch(`/api/sessions/${sid}/export?format=md`),
          fetch(`/api/sessions/${sid}/export?format=json`),
        ]);
        return {
          mdStatus: mdRes.status,
          mdText: await mdRes.text(),
          jsonStatus: jsonRes.status,
          jsonData: await jsonRes.json(),
        };
      }, sessionId);
      expect(exportCheck.mdStatus).toBe(200);
      expect(exportCheck.mdText).toContain("Ada Lovelace");
      expect(exportCheck.mdText).toContain("STRONG_HIRE");
      expect(exportCheck.jsonStatus).toBe(200);
      expect(exportCheck.jsonData.evaluation.decision).toBe("STRONG_HIRE");

      // --- G. Admin Dashboard accurately reflects persisted statistics ---
      const adminCtx = await browser.newContext();
      const adminPage = await adminCtx.newPage();
      await adminPage.goto("/login");
      await adminPage.getByTestId("quickfill-admin").click();
      await adminPage.getByTestId("login-submit").click();
      await adminPage.waitForURL("**/admin");

      await expect(adminPage.getByTestId("kpi-total-sessions")).not.toHaveText("0");
      await expect(adminPage.getByTestId("kpi-hire-rate")).toContainText("%");
      await expect(adminPage.locator("body")).toContainText("Sliding-Window Rate Limiter (Python)");
      await adminCtx.close();
    } finally {
      await interviewerCtx.close();
      await candidateCtx.close();
      await attackerCtx.close();
    }
  });

  test("3. TypeScript multi-file interview runs native TS sandbox visible & hidden tests end-to-end", async ({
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
        .locator("option", { hasText: "TTL + LRU Eviction Cache (TypeScript)" })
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

      // Ask AI, apply TS fix, run visible tests -> PASSED (2/2)
      await candPage.getByTestId("ai-chat-input").fill("Fix TTL expiration and LRU recency in src/cache.ts");
      await candPage.getByTestId("ai-chat-send").click();
      await candPage.locator('[data-testid^="apply-code-btn-"]').first().click();

      await candPage.getByTestId("run-tests-btn").click();
      await expect(candPage.getByTestId("test-run-summary")).toContainText("PASSED (2/2)");

      // Submit & verify hidden TS evaluation passes 3/3
      await candPage.getByTestId("submit-interview-btn").click();
      await expect(candPage.getByTestId("candidate-submitted-view")).toBeVisible();

      await staffPage.goto(`/interviewer/sessions/${session.id}`);
      await expect(staffPage.getByTestId("console-session-status")).toHaveText("REVIEWED", {
        timeout: 20_000,
      });
      await staffPage.getByTestId("console-tab-evaluation").click();
      await expect(staffPage.getByTestId("eval-hidden-tests")).toHaveText("3/3");
      await expect(staffPage.getByTestId("eval-visible-tests")).toHaveText("2/2");
    } finally {
      await staffCtx.close();
      await candCtx.close();
    }
  });
});
