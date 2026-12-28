import { defineConfig, devices } from "@playwright/test";

const e2ePort = process.env.E2E_PORT || "3101";
const baseURL = process.env.E2E_BASE_URL || `http://127.0.0.1:${e2ePort}`;

export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: process.env.E2E_SKIP_WEBSERVER
    ? undefined
    : {
        command: `npm run start -- --port ${e2ePort}`,
        url: `${baseURL}/login`,
        reuseExistingServer: false,
        timeout: 60_000,
        env: {
          ...process.env,
          SANDBOX_MODE: "local-fallback",
          AIS_ALLOW_TRUSTED_LOCAL_FALLBACK: "true",
        },
      },
});
