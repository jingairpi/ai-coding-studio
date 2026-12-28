import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  estimateExerciseArchiveBytes,
  estimateTarEntryBytes,
  MAX_EXERCISE_PACKAGE_TAR_BYTES,
} from "@ais/shared";
import {
  buildTarBuffer,
  DEFAULT_SANDBOX_IMAGES,
  executeInSandbox,
  resolveDefaultSandboxTimeoutMs,
  resolveSandboxImage,
} from "../src/index.ts";
import { buildNodeRunnerScript, buildPythonRunnerScript } from "../src/runners.ts";

interface MockK8sBehavior {
  onPodGet?: (
    podName: string,
    pollCount: number
  ) => { status?: number; body?: Record<string, unknown>; dropSocket?: boolean };
  onPodLogs?: (podName: string, runnerMarker: string | null) => { status?: number; body: string };
}

async function startMockK8sServer(behavior: MockK8sBehavior) {
  const createdConfigMaps: Array<{ name: string; tarBase64: string }> = [];
  const createdPods: Array<{ name: string; spec: Record<string, unknown> }> = [];
  const deletedResources: string[] = [];
  const pollCounts = new Map<string, number>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const method = req.method || "GET";

      if (method === "POST" && url.pathname.endsWith("/configmaps")) {
        const parsed = JSON.parse(bodyStr);
        createdConfigMaps.push({
          name: parsed.metadata.name,
          tarBase64: parsed.binaryData["workspace.tar"],
        });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(parsed));
        return;
      }

      if (method === "POST" && url.pathname.endsWith("/pods")) {
        const parsed = JSON.parse(bodyStr);
        createdPods.push({ name: parsed.metadata.name, spec: parsed.spec });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(parsed));
        return;
      }

      const logMatch = /\/pods\/([^/]+)\/log$/.exec(url.pathname);
      if (method === "GET" && logMatch) {
        const podName = decodeURIComponent(logMatch[1]);
        const cm = createdConfigMaps.find((c) => c.name === podName);
        const tarText = cm ? Buffer.from(cm.tarBase64, "base64").toString("utf8") : "";
        const markerMatch = /__AIS_RESULT_[a-f0-9]{16}__:/.exec(tarText);
        const logRes = behavior.onPodLogs
          ? behavior.onPodLogs(podName, markerMatch ? markerMatch[0] : null)
          : { status: 200, body: "" };
        res.writeHead(logRes.status ?? 200, { "Content-Type": "text/plain" });
        res.end(logRes.body);
        return;
      }

      const podMatch = /\/pods\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && podMatch) {
        const podName = decodeURIComponent(podMatch[1]);
        const count = (pollCounts.get(podName) ?? 0) + 1;
        pollCounts.set(podName, count);
        const podRes = behavior.onPodGet
          ? behavior.onPodGet(podName, count)
          : {
              status: 200,
              body: {
                status: {
                  phase: "Succeeded",
                  containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
                },
              },
            };
        if (podRes.dropSocket) {
          req.socket.destroy();
          return;
        }
        res.writeHead(podRes.status ?? 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(podRes.body ?? {}));
        return;
      }

      if (method === "DELETE") {
        deletedResources.push(url.pathname);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "Success" }));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    createdConfigMaps,
    createdPods,
    deletedResources,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("packages/sandbox — Kubernetes Ephemeral Pod Executor", () => {
  const prevApiUrl = process.env.K8S_API_URL;
  const prevToken = process.env.K8S_BEARER_TOKEN;
  const prevNs = process.env.K8S_SANDBOX_NAMESPACE;
  const prevStartup = process.env.K8S_SANDBOX_STARTUP_TIMEOUT_MS;

  afterEach(() => {
    if (prevApiUrl === undefined) delete process.env.K8S_API_URL;
    else process.env.K8S_API_URL = prevApiUrl;
    if (prevToken === undefined) delete process.env.K8S_BEARER_TOKEN;
    else process.env.K8S_BEARER_TOKEN = prevToken;
    if (prevNs === undefined) delete process.env.K8S_SANDBOX_NAMESPACE;
    else process.env.K8S_SANDBOX_NAMESPACE = prevNs;
    if (prevStartup === undefined) delete process.env.K8S_SANDBOX_STARTUP_TIMEOUT_MS;
    else process.env.K8S_SANDBOX_STARTUP_TIMEOUT_MS = prevStartup;
  });

  it("packs nested files and long (>100 byte) paths via POSIX PAX extended header without truncation", () => {
    const longFilename = `${"very_long_module_name_".repeat(5)}solution.py`;
    expect(longFilename.length).toBeGreaterThan(100);
    const tar = buildTarBuffer([
      { path: "src/app.py", content: "print('ok')\n" },
      { path: longFilename, content: "x = 1\n" },
    ]);
    expect(tar.length % 512).toBe(0);
    const asText = tar.toString("utf8");
    expect(asText).toContain("src/app.py");
    expect(asText).toContain(`path=${longFilename}\n`);
  });

  it("runs hardened Pod with Pod name independent of result nonce, preserves tail marker in >64KB logs, and cleans up", async () => {
    let observedMarker: string | null = null;
    const mock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Succeeded",
            containerStatuses: [{ state: { terminated: { exitCode: 0, reason: "Completed" } } }],
          },
        },
      }),
      onPodLogs: (_podName, marker) => {
        observedMarker = marker;
        const noisyPrefix = "verbose debug line\n".repeat(5000); // > 90 KB
        return {
          body: `${noisyPrefix}${marker}${JSON.stringify({
            passed: 2,
            total: 2,
            cases: [
              { name: "test_a", passed: true },
              { name: "test_b", passed: true },
            ],
          })}\n`,
        };
      },
    });

    try {
      process.env.K8S_API_URL = mock.apiUrl;
      process.env.K8S_BEARER_TOKEN = "test-sa-token";
      process.env.K8S_SANDBOX_NAMESPACE = "ais-sandbox";

      const result = await executeInSandbox({
        language: "python",
        mode: "k8s",
        workspaceFiles: [{ path: "solution.py", content: "def add(a, b): return a + b\n", readOnly: false }],
        testFiles: [{ path: "test_solution.py", content: "import unittest\n", readOnly: true }],
      });

      expect(result.sandboxMode).toBe("K8S_POD");
      expect(result.status).toBe("PASSED");
      expect(result.passedCount).toBe(2);
      expect(result.totalCount).toBe(2);

      // Pod name must NOT leak the result marker nonce (which candidate code could read via os.hostname())
      expect(mock.createdPods).toHaveLength(1);
      expect(observedMarker).toBeTruthy();
      const nonce = observedMarker!.replace("__AIS_RESULT_", "").replace("__:", "");
      expect(mock.createdPods[0].name).not.toContain(nonce);

      const podSpec = mock.createdPods[0].spec as {
        automountServiceAccountToken: boolean;
        restartPolicy: string;
        securityContext: { runAsNonRoot: boolean };
        containers: Array<{
          securityContext: { readOnlyRootFilesystem: boolean; allowPrivilegeEscalation: boolean };
        }>;
      };
      expect(podSpec.automountServiceAccountToken).toBe(false);
      expect(podSpec.restartPolicy).toBe("Never");
      expect(podSpec.securityContext.runAsNonRoot).toBe(true);
      expect(podSpec.containers[0].securityContext.readOnlyRootFilesystem).toBe(true);
      expect(podSpec.containers[0].securityContext.allowPrivilegeEscalation).toBe(false);

      expect(mock.deletedResources.some((p) => p.includes("/pods/ais-run-"))).toBe(true);
      expect(mock.deletedResources.some((p) => p.includes("/configmaps/ais-run-"))).toBe(true);
    } finally {
      await mock.close();
    }
  });

  it("classifies OOMKilled / exit code 137 as TIMEOUT with resource-limit notice", async () => {
    const mock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Failed",
            containerStatuses: [{ state: { terminated: { exitCode: 137, reason: "OOMKilled" } } }],
          },
        },
      }),
      onPodLogs: () => ({ body: "allocating 1GB..." }),
    });

    try {
      process.env.K8S_API_URL = mock.apiUrl;
      const result = await executeInSandbox({
        language: "python",
        mode: "k8s",
        workspaceFiles: [{ path: "solution.py", content: "x = 'a' * (10**9)\n", readOnly: false }],
        testFiles: [{ path: "test_solution.py", content: "", readOnly: true }],
      });

      expect(result.status).toBe("TIMEOUT");
      expect(result.exitCode).toBe(137);
      expect(result.stderr).toContain("memory/resource limit");
      expect(result.stderr).toContain("allocating 1GB...");
    } finally {
      await mock.close();
    }
  });

  it("classifies unschedulable Pending, ImagePullBackOff, HTTP 503 poll errors, and log-fetch errors as UNAVAILABLE", async () => {
    const cases: Array<{ name: string; behavior: MockK8sBehavior }> = [
      {
        name: "Unschedulable Pending",
        behavior: {
          onPodGet: () => ({
            body: {
              status: {
                phase: "Pending",
                conditions: [
                  {
                    type: "PodScheduled",
                    status: "False",
                    reason: "Unschedulable",
                    message: "0/3 nodes available: insufficient cpu",
                  },
                ],
              },
            },
          }),
        },
      },
      {
        name: "ImagePullBackOff",
        behavior: {
          onPodGet: () => ({
            body: {
              status: {
                phase: "Pending",
                containerStatuses: [
                  { state: { waiting: { reason: "ImagePullBackOff", message: "pull backoff" } } },
                ],
              },
            },
          }),
        },
      },
      {
        name: "HTTP 503 during poll",
        behavior: {
          onPodGet: () => ({ status: 503, body: { message: "apiserver overloaded" } }),
        },
      },
      {
        name: "Failed /log retrieval",
        behavior: {
          onPodGet: () => ({
            body: {
              status: {
                phase: "Succeeded",
                containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
              },
            },
          }),
          onPodLogs: () => ({ status: 500, body: "kubelet unavailable" }),
        },
      },
    ];

    for (const c of cases) {
      const mock = await startMockK8sServer(c.behavior);
      try {
        process.env.K8S_API_URL = mock.apiUrl;
        process.env.K8S_SANDBOX_STARTUP_TIMEOUT_MS = "400";
        const result = await executeInSandbox({
          language: "python",
          mode: "k8s",
          timeoutMs: 400,
          workspaceFiles: [{ path: "solution.py", content: "pass\n", readOnly: false }],
          testFiles: [{ path: "test_solution.py", content: "", readOnly: true }],
        });
        expect(result.status, c.name).toBe("UNAVAILABLE");
        expect(mock.deletedResources.length, c.name).toBe(2);
      } finally {
        await mock.close();
      }
    }
  });

  it("sets TMPDIR=/work/.tmp and mkdir -p /work/.tmp for Go K8s Pods and recovers from transient Unschedulable", async () => {
    const mock = await startMockK8sServer({
      onPodGet: (_podName, pollCount) => {
        if (pollCount === 1) {
          return {
            body: {
              status: {
                phase: "Pending",
                conditions: [
                  {
                    type: "PodScheduled",
                    status: "False",
                    reason: "Unschedulable",
                    message: "waiting for autoscaler",
                  },
                ],
              },
            },
          };
        }
        return {
          body: {
            status: {
              phase: "Succeeded",
              containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
            },
          },
        };
      },
      onPodLogs: () => ({
        status: 200,
        body: '{"Action":"run","Test":"TestGoK8s"}\n{"Action":"pass","Test":"TestGoK8s","Elapsed":0.01}\n',
      }),
    });

    try {
      process.env.K8S_API_URL = mock.apiUrl;
      process.env.K8S_SANDBOX_STARTUP_TIMEOUT_MS = "3000";
      const result = await executeInSandbox({
        language: "go",
        mode: "k8s",
        timeoutMs: 3000,
        workspaceFiles: [
          { path: "go.mod", content: "module example/k8s\n\ngo 1.22\n", readOnly: true },
          { path: "main.go", content: "package k8s\n", readOnly: false },
        ],
        testFiles: [{ path: "main_test.go", content: "package k8s\n", readOnly: true }],
      });
      expect(result.status).toBe("PASSED");
      expect(result.passedCount).toBe(1);
      expect(result.totalCount).toBe(1);

      const container = (mock.createdPods[0].spec.containers as Array<Record<string, unknown>>)[0];
      const cmdStr = (container.command as string[]).join(" ");
      expect(cmdStr).toContain("mkdir -p /work/.tmp");
      expect(cmdStr).toContain("go test -vet=off -json");
      const envList = container.env as Array<{ name: string; value: string }>;
      expect(envList.find((e) => e.name === "TMPDIR")?.value).toBe("/work/.tmp");
      expect(envList.find((e) => e.name === "GOMAXPROCS")?.value).toBe("2");
      const resources = container.resources as { limits: { cpu: string; memory: string } };
      expect(resources.limits.cpu).toBe("2000m");
      expect(resources.limits.memory).toBe("512Mi");
      expect(container.image).toBe(DEFAULT_SANDBOX_IMAGES.go);
      expect(DEFAULT_SANDBOX_IMAGES.python).toContain("@sha256:");
      expect(DEFAULT_SANDBOX_IMAGES.typescript).toContain("@sha256:");
      expect(DEFAULT_SANDBOX_IMAGES.go).toContain("@sha256:");
      expect(cmdStr).toContain("/opt/gocache");
      // Verify per-language default timeouts (12s Python/TS, 30s Go) when SANDBOX_TIMEOUT_MS is unset
      const prevTimeout = process.env.SANDBOX_TIMEOUT_MS;
      delete process.env.SANDBOX_TIMEOUT_MS;
      try {
        expect(resolveDefaultSandboxTimeoutMs("python")).toBe(12_000);
        expect(resolveDefaultSandboxTimeoutMs("typescript")).toBe(12_000);
        expect(resolveDefaultSandboxTimeoutMs("go")).toBe(30_000);
      } finally {
        if (prevTimeout !== undefined) process.env.SANDBOX_TIMEOUT_MS = prevTimeout;
      }
      // Verify SANDBOX_IMAGE_GO override is honored dynamically
      const prevGoImg = process.env.SANDBOX_IMAGE_GO;
      process.env.SANDBOX_IMAGE_GO = "ghcr.io/example/warm-go:1.23-alpine";
      try {
        expect(resolveSandboxImage("go")).toBe("ghcr.io/example/warm-go:1.23-alpine");
      } finally {
        if (prevGoImg === undefined) delete process.env.SANDBOX_IMAGE_GO;
        else process.env.SANDBOX_IMAGE_GO = prevGoImg;
      }
    } finally {
      await mock.close();
    }
  });

  it("enforces execution timeout on a Running pod and deletes both Pod and ConfigMap", async () => {
    const mock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Running",
            containerStatuses: [{ state: { running: { startedAt: new Date().toISOString() } } }],
          },
        },
      }),
      onPodLogs: () => ({ body: "infinite loop..." }),
    });

    try {
      process.env.K8S_API_URL = mock.apiUrl;
      const result = await executeInSandbox({
        language: "python",
        mode: "k8s",
        timeoutMs: 250,
        workspaceFiles: [{ path: "solution.py", content: "while True: pass\n", readOnly: false }],
        testFiles: [{ path: "test_solution.py", content: "", readOnly: true }],
      });

      expect(result.status).toBe("TIMEOUT");
      expect(result.exitCode).toBe(124);
      expect(mock.deletedResources.some((p) => p.includes("/pods/ais-run-"))).toBe(true);
      expect(mock.deletedResources.some((p) => p.includes("/configmaps/ais-run-"))).toBe(true);
    } finally {
      await mock.close();
    }
  });

  it("rejects forged result markers", async () => {
    const mock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Succeeded",
            containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
          },
        },
      }),
      onPodLogs: () => ({
        body: `__AIS_RESULT_0000000000000000__:${JSON.stringify({
          passed: 99,
          total: 99,
          cases: [{ name: "forged", passed: true }],
        })}\n`,
      }),
    });

    try {
      process.env.K8S_API_URL = mock.apiUrl;
      const result = await executeInSandbox({
        language: "python",
        mode: "k8s",
        workspaceFiles: [{ path: "solution.py", content: "pass\n", readOnly: false }],
        testFiles: [{ path: "test_solution.py", content: "", readOnly: true }],
      });

      expect(result.status).toBe("ERROR");
      expect(result.passedCount).toBe(0);
    } finally {
      await mock.close();
    }
  });

  it("classifies node-pressure eviction as UNAVAILABLE and Pod/EmptyDir/container storage-limit evictions as TIMEOUT", async () => {
    const evictionCases: Array<{
      name: string;
      message: string;
      expectedStatus: "UNAVAILABLE" | "TIMEOUT";
    }> = [
      {
        name: "Node resource pressure",
        message: "The node was low on resource: ephemeral-storage. Container runner was using 12Mi.",
        expectedStatus: "UNAVAILABLE",
      },
      {
        name: "Pod aggregate storage limit",
        message: "Pod ephemeral local storage usage exceeds the total limit of containers 512Mi.",
        expectedStatus: "TIMEOUT",
      },
      {
        name: "EmptyDir volume size limit",
        message: 'Usage of EmptyDir volume "work" exceeds the limit "512Mi".',
        expectedStatus: "TIMEOUT",
      },
      {
        name: "Container local ephemeral storage limit",
        message: 'Container runner exceeded its local ephemeral storage limit "512Mi".',
        expectedStatus: "TIMEOUT",
      },
    ];

    for (const c of evictionCases) {
      const mock = await startMockK8sServer({
        onPodGet: () => ({
          body: {
            status: {
              phase: "Failed",
              reason: "Evicted",
              message: c.message,
            },
          },
        }),
        onPodLogs: () => ({ body: "" }),
      });
      try {
        process.env.K8S_API_URL = mock.apiUrl;
        const res = await executeInSandbox({
          language: "python",
          mode: "k8s",
          workspaceFiles: [{ path: "solution.py", content: "pass\n", readOnly: false }],
          testFiles: [{ path: "test_solution.py", content: "", readOnly: true }],
        });
        expect(res.status, c.name).toBe(c.expectedStatus);
      } finally {
        await mock.close();
      }
    }
  });

  it("classifies Go multi-package build failure as ERROR even when another package passes in K8s Pod", async () => {
    const mock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Failed",
            containerStatuses: [{ state: { terminated: { exitCode: 1 } } }],
          },
        },
      }),
      onPodLogs: () => ({
        body: [
          '{"Action":"run","Package":"example/good","Test":"TestOk"}',
          '{"Action":"pass","Package":"example/good","Test":"TestOk","Elapsed":0.01}',
          '{"Action":"build-output","ImportPath":"example/bad","Output":"./bad.go:2:1: syntax error\\n"}',
          '{"Action":"build-fail","ImportPath":"example/bad"}',
        ].join("\n"),
      }),
    });
    try {
      process.env.K8S_API_URL = mock.apiUrl;
      const res = await executeInSandbox({
        language: "go",
        mode: "k8s",
        workspaceFiles: [
          { path: "go.mod", content: "module example/multi\n\ngo 1.22\n", readOnly: true },
          { path: "main.go", content: "package multi\n", readOnly: false },
        ],
        testFiles: [{ path: "main_test.go", content: "package multi\n", readOnly: true }],
      });
      expect(res.status).toBe("ERROR");
      expect(res.passedCount).toBe(1);
      expect(res.totalCount).toBe(1);
      expect(res.stderr).toContain("syntax error");

      // Filtered single test in the healthy package MUST still pass despite unrelated package build failure
      const filteredRes = await executeInSandbox({
        language: "go",
        mode: "k8s",
        testNameFilter: "TestOk",
        workspaceFiles: [
          { path: "go.mod", content: "module example/multi\n\ngo 1.22\n", readOnly: true },
          { path: "main.go", content: "package multi\n", readOnly: false },
        ],
        testFiles: [{ path: "main_test.go", content: "package multi\n", readOnly: true }],
      });
      expect(filteredRes.status).toBe("PASSED");
      expect(filteredRes.passedCount).toBe(1);
      expect(filteredRes.totalCount).toBe(1);
    } finally {
      await mock.close();
    }
  });

  it("reports ERROR for filtered duplicate Go test name when either matched package crashes regardless of event order", async () => {
    const pkgAEvents = [
      '{"Action":"run","Package":"example/a","Test":"TestOK"}',
      '{"Action":"pass","Package":"example/a","Test":"TestOK","Elapsed":0.01}',
      '{"Action":"fail","Package":"example/a","Elapsed":0.02}',
    ];
    const pkgBEvents = [
      '{"Action":"run","Package":"example/b","Test":"TestOK"}',
      '{"Action":"pass","Package":"example/b","Test":"TestOK","Elapsed":0.01}',
      '{"Action":"pass","Package":"example/b","Elapsed":0.02}',
    ];

    for (const [label, lines] of [
      ["A then B", [...pkgAEvents, ...pkgBEvents]],
      ["B then A", [...pkgBEvents, ...pkgAEvents]],
    ] as const) {
      const mock = await startMockK8sServer({
        onPodGet: () => ({
          body: {
            status: {
              phase: "Failed",
              containerStatuses: [{ state: { terminated: { exitCode: 1 } } }],
            },
          },
        }),
        onPodLogs: () => ({ body: lines.join("\n") }),
      });
      try {
        process.env.K8S_API_URL = mock.apiUrl;
        const res = await executeInSandbox({
          language: "go",
          mode: "k8s",
          testNameFilter: "TestOK",
          workspaceFiles: [
            { path: "go.mod", content: "module example/dup\n\ngo 1.22\n", readOnly: true },
            { path: "main.go", content: "package dup\n", readOnly: false },
          ],
          testFiles: [{ path: "main_test.go", content: "package dup\n", readOnly: true }],
        });
        expect(res.status, label).toBe("ERROR");
      } finally {
        await mock.close();
      }
    }
  });

  it("keeps real buildTarBuffer() archive strictly below Kubernetes 1 MiB ConfigMap limit at max package + candidate budgets", () => {
    // 1. Verify estimateTarEntryBytes >= actual tar entry bytes across ASCII, short Unicode, and long multibyte paths
    for (const sample of [
      { path: "a.py", content: "" },
      { path: "é.py", content: "x" },
      { path: "tests/test_é12.py", content: "import unittest\n" },
      { path: `tests/${"a".repeat(130)}/test_long.py`, content: "pass\n" },
      { path: `tests/${"é".repeat(45)}/${"α".repeat(45)}/test_mb.py`, content: "y".repeat(513) },
    ]) {
      const actualEntryBytes = buildTarBuffer([sample]).length - 1024;
      const estimatedEntryBytes = estimateTarEntryBytes(
        sample.path,
        Buffer.byteLength(sample.content, "utf8")
      );
      expect(estimatedEntryBytes, sample.path).toBeGreaterThanOrEqual(actualEntryBytes);
    }

    // 2. Construct a valid package right at the 256 KiB cap (258..262 KiB) including short Unicode
    //    test paths AND 80 empty editable starter files that each trigger +512 B block growth when edited.
    const emptyEditableStarters = Array.from({ length: 80 }, (_, i) => ({
      path: `src/m_${String(i).padStart(2, "0")}.py`,
      content: "",
      readOnly: false,
    }));
    const mainStarter = { path: "app.py", content: "a".repeat(86_000), readOnly: false };
    const starterFiles = [mainStarter, ...emptyEditableStarters];
    const visibleTests = Array.from({ length: 25 }, (_, i) => ({
      path: `tests/test_é_${String(i).padStart(2, "0")}.py`,
      content: "import unittest\n",
      readOnly: true,
    }));
    const hiddenTests = [
      { path: "tests/test_hidden.py", content: "h".repeat(12_000), readOnly: true },
    ];
    const hiddenPhases = [
      {
        id: "phase-2",
        title: "Phase 2",
        files: [{ path: "phase2.py", content: "p".repeat(10_000), readOnly: false }],
      },
    ];

    const est = estimateExerciseArchiveBytes({
      starterFiles,
      visibleTests,
      hiddenTests,
      hiddenPhases,
    });
    expect(est).toBeGreaterThanOrEqual(256_000);
    expect(est).toBeLessThanOrEqual(MAX_EXERCISE_PACKAGE_TAR_BYTES);

    // Candidate adds 1 byte to every one of the 80 empty starter files (80 B content, +40,960 B tar padding)
    // plus 50 candidate-created files with long multibyte paths using the remaining 549,920 bytes (= 550,000 B total).
    const editedEmptyStarters = emptyEditableStarters.map((f) => ({ ...f, content: "x" }));
    const candidateFiles = Array.from({ length: 50 }, (_, i) => ({
      path: `cand/${"β".repeat(45)}/${"γ".repeat(45)}/f_${String(i).padStart(2, "0")}.py`,
      content: "x".repeat(i === 0 ? 10_920 : 11_000),
    }));
    const allTestPaths = [...visibleTests, ...hiddenTests].map((t) => t.path);
    const pyRunnerContent = buildPythonRunnerScript("__AIS_RESULT_TEST__:", allTestPaths);
    const nodeRunnerContent = buildNodeRunnerScript("__AIS_RESULT_TEST__:", allTestPaths);

    for (const [runnerPath, runnerContent] of [
      ["_ais_runner.py", pyRunnerContent],
      ["_ais_runner.mjs", nodeRunnerContent],
    ] as const) {
      const tarBuf = buildTarBuffer([
        mainStarter,
        ...editedEmptyStarters,
        ...visibleTests,
        ...hiddenTests,
        ...hiddenPhases.flatMap((ph) => ph.files),
        ...candidateFiles,
        { path: runnerPath, content: runnerContent },
      ]);
      expect(tarBuf.length, runnerPath).toBeLessThan(1_048_576);
    }
  });

  it("targets only the selected Go package in K8s Pod execution when testNameFilter is package-qualified", async () => {
    const mock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Succeeded",
            containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
          },
        },
      }),
      onPodLogs: () => ({
        body: [
          '{"Action":"run","Package":"example/a","Test":"TestOK"}',
          '{"Action":"pass","Package":"example/a","Test":"TestOK","Elapsed":0.01}',
          '{"Action":"pass","Package":"example/a","Elapsed":0.02}',
        ].join("\n"),
      }),
    });

    try {
      process.env.K8S_API_URL = mock.apiUrl;
      const res = await executeInSandbox({
        language: "go",
        mode: "k8s",
        testNameFilter: "example/a::TestOK",
        workspaceFiles: [
          { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
          { path: "a/a.go", content: "package a\n", readOnly: false },
          { path: "b/b.go", content: "package b\n", readOnly: false },
        ],
        testFiles: [
          { path: "a/a_test.go", content: "package a\n", readOnly: true },
          { path: "b/b_test.go", content: "package b\n", readOnly: true },
        ],
      });
      expect(res.status).toBe("PASSED");
      expect(res.passedCount).toBe(1);
      expect(res.totalCount).toBe(1);
      expect(res.testCases.map((c) => c.name)).toEqual(["example/a::TestOK"]);

      const container = (
        mock.createdPods[0].spec.containers as Array<{
          command: string[];
          env: Array<{ name: string; value: string }>;
        }>
      )[0];
      expect(container.command.join(" ")).toContain('"$AIS_GO_RUN_REGEX" "$AIS_GO_PKG"');
      expect(container.env).toContainEqual({ name: "AIS_GO_RUN_REGEX", value: "^TestOK$" });
      // Resolves to workspace-relative directory "./a" derived from go.mod + official test files
      expect(container.env).toContainEqual({ name: "AIS_GO_PKG", value: "./a" });

      // Attempting to target Go stdlib ("errors::TestIs") is rejected BEFORE creating any K8s Pod
      const stdlibRes = await executeInSandbox({
        language: "go",
        mode: "k8s",
        testNameFilter: "errors::TestIs",
        workspaceFiles: [
          { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
          { path: "a/a.go", content: "package a\n", readOnly: false },
        ],
        testFiles: [{ path: "a/a_test.go", content: "package a\n", readOnly: true }],
      });
      expect(stdlibRes.status).toBe("ERROR");
      expect(mock.createdPods).toHaveLength(1);
    } finally {
      await mock.close();
    }

    // Bare Go filter matching TestOK across multiple packages (even if second package skips) -> explicit ambiguity ERROR
    for (const secondAction of ["pass", "skip"] as const) {
      const bareMock = await startMockK8sServer({
        onPodGet: () => ({
          body: {
            status: {
              phase: "Succeeded",
              containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
            },
          },
        }),
        onPodLogs: () => ({
          body: [
            '{"Action":"run","Package":"example/a","Test":"TestOK"}',
            '{"Action":"pass","Package":"example/a","Test":"TestOK","Elapsed":0.01}',
            '{"Action":"pass","Package":"example/a","Elapsed":0.02}',
            '{"Action":"run","Package":"example/b","Test":"TestOK"}',
            `{"Action":"${secondAction}","Package":"example/b","Test":"TestOK","Elapsed":0.01}`,
            '{"Action":"pass","Package":"example/b","Elapsed":0.02}',
          ].join("\n"),
        }),
      });
      try {
        process.env.K8S_API_URL = bareMock.apiUrl;
        const bareRes = await executeInSandbox({
          language: "go",
          mode: "k8s",
          testNameFilter: "TestOK",
          workspaceFiles: [
            { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
            { path: "a/a.go", content: "package a\n", readOnly: false },
            { path: "b/b.go", content: "package b\n", readOnly: false },
          ],
          testFiles: [
            { path: "a/a_test.go", content: "package a\n", readOnly: true },
            { path: "b/b_test.go", content: "package b\n", readOnly: true },
          ],
        });
        expect(bareRes.status).toBe("ERROR");
        expect(bareRes.stderr).toContain("Ambiguous exact filter");
      } finally {
        await bareMock.close();
      }
    }

    // Single-package truncated (>2 MiB) Go structured JSON log stream MUST fail closed with explicit truncation ERROR
    const hugeLines = [
      '{"Action":"run","Package":"example/a","Test":"TestOK"}',
      ...Array.from(
        { length: 650 },
        (_, i) =>
          `{"Action":"output","Package":"example/a","Test":"TestOK","Output":"${i}:${"x".repeat(4000)}\\n"}`
      ),
      '{"Action":"pass","Package":"example/a","Test":"TestOK","Elapsed":0.01}',
      '{"Action":"pass","Package":"example/a","Elapsed":0.02}',
    ].join("\n");
    const truncMock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Succeeded",
            containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
          },
        },
      }),
      onPodLogs: () => ({ body: hugeLines }),
    });
    try {
      process.env.K8S_API_URL = truncMock.apiUrl;
      const truncRes = await executeInSandbox({
        language: "go",
        mode: "k8s",
        testNameFilter: "example/a::TestOK",
        workspaceFiles: [
          { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
          { path: "a/a.go", content: "package a\n", readOnly: false },
        ],
        testFiles: [{ path: "a/a_test.go", content: "package a\n", readOnly: true }],
      });
      expect(truncRes.status).toBe("ERROR");
      expect(truncRes.stderr).toContain("exceeded the 2 MiB capture limit");
    } finally {
      await truncMock.close();
    }

    // Unrelated Go package init panic MUST NEVER qualify for the unrelated-build-failure exception -> ERROR
    const panicMock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Failed",
            containerStatuses: [{ state: { terminated: { exitCode: 1 } } }],
          },
        },
      }),
      onPodLogs: () => ({
        body: [
          '{"Action":"run","Package":"example/a","Test":"TestOK"}',
          '{"Action":"pass","Package":"example/a","Test":"TestOK","Elapsed":0.01}',
          '{"Action":"pass","Package":"example/a","Elapsed":0.02}',
          '{"Action":"start","Package":"example/b"}',
          '{"Action":"output","Package":"example/b","Output":"panic: initialization failed\\n"}',
          '{"Action":"fail","Package":"example/b","Elapsed":0.01}',
        ].join("\n"),
      }),
    });
    try {
      process.env.K8S_API_URL = panicMock.apiUrl;
      const panicRes = await executeInSandbox({
        language: "go",
        mode: "k8s",
        testNameFilter: "TestOK",
        workspaceFiles: [
          { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
          { path: "a/a.go", content: "package a\n", readOnly: false },
          { path: "b/b.go", content: "package b\n", readOnly: false },
        ],
        testFiles: [
          { path: "a/a_test.go", content: "package a\n", readOnly: true },
          { path: "b/b_test.go", content: "package b\n", readOnly: true },
        ],
      });
      expect(panicRes.status).toBe("ERROR");
      expect(panicRes.stderr).toContain("panic: initialization failed");
    } finally {
      await panicMock.close();
    }

    // Runtime failure printing an exact "FAIL\texample/b [build failed]" line followed by a timed FAIL MUST NOT spoof build-failure exception -> ERROR
    for (const spoofLine of [
      "[setup failed] no data\\n",
      "FAIL\\texample/b [build failed]\\n",
      "FAIL\\texample/other [build failed]\\n",
    ]) {
      const spoofMock = await startMockK8sServer({
        onPodGet: () => ({
          body: {
            status: {
              phase: "Failed",
              containerStatuses: [{ state: { terminated: { exitCode: 1 } } }],
            },
          },
        }),
        onPodLogs: () => ({
          body: [
            '{"Action":"run","Package":"example/a","Test":"TestOK"}',
            '{"Action":"pass","Package":"example/a","Test":"TestOK","Elapsed":0.01}',
            '{"Action":"pass","Package":"example/a","Elapsed":0.02}',
            '{"Action":"start","Package":"example/b"}',
            `{"Action":"output","Package":"example/b","Output":"${spoofLine}"}`,
            '{"Action":"output","Package":"example/b","Output":"FAIL\\texample/b\\t0.002s\\n"}',
            '{"Action":"fail","Package":"example/b","Elapsed":0.002}',
          ].join("\n"),
        }),
      });
      try {
        process.env.K8S_API_URL = spoofMock.apiUrl;
        const spoofRes = await executeInSandbox({
          language: "go",
          mode: "k8s",
          testNameFilter: "TestOK",
          workspaceFiles: [
            { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
            { path: "a/a.go", content: "package a\n", readOnly: false },
            { path: "b/b.go", content: "package b\n", readOnly: false },
          ],
          testFiles: [
            { path: "a/a_test.go", content: "package a\n", readOnly: true },
            { path: "b/b_test.go", content: "package b\n", readOnly: true },
          ],
        });
        expect(spoofRes.status).toBe("ERROR");
      } finally {
        await spoofMock.close();
      }
    }

    // Genuine Go build-fail with distinct build ImportPath ("example/b [example/b.test]" or "example/dependency")
    // and positive Elapsed on the correlated FailedBuild package fail event MUST still allow filtered PASSED 1/1
    for (const buildId of ["example/b [example/b.test]", "example/dependency"]) {
      const buildFailMock = await startMockK8sServer({
        onPodGet: () => ({
          body: {
            status: {
              phase: "Failed",
              containerStatuses: [{ state: { terminated: { exitCode: 1 } } }],
            },
          },
        }),
        onPodLogs: () => ({
          body: [
            '{"Action":"run","Package":"example/a","Test":"TestOK"}',
            '{"Action":"pass","Package":"example/a","Test":"TestOK","Elapsed":0.01}',
            '{"Action":"pass","Package":"example/a","Elapsed":0.02}',
            `{"Action":"build-fail","ImportPath":${JSON.stringify(buildId)}}`,
            '{"Action":"start","Package":"example/b"}',
            '{"Action":"output","Package":"example/b","Output":"FAIL\\texample/b [build failed]\\n"}',
            `{"Action":"fail","Package":"example/b","Elapsed":0.002,"FailedBuild":${JSON.stringify(buildId)}}`,
          ].join("\n"),
        }),
      });
      try {
        process.env.K8S_API_URL = buildFailMock.apiUrl;
        const bfRes = await executeInSandbox({
          language: "go",
          mode: "k8s",
          testNameFilter: "TestOK",
          workspaceFiles: [
            { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
            { path: "a/a.go", content: "package a\n", readOnly: false },
            { path: "b/b.go", content: "package b\n", readOnly: false },
          ],
          testFiles: [
            { path: "a/a_test.go", content: "package a\n", readOnly: true },
            { path: "b/b_test.go", content: "package b\n", readOnly: true },
          ],
        });
        expect(bfRes.status).toBe("PASSED");
        expect(bfRes.passedCount).toBe(1);
        expect(bfRes.totalCount).toBe(1);
      } finally {
        await buildFailMock.close();
      }
    }

    // Prototype key filter ("constructor") must never throw on casePackages lookup
    const protoMock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Succeeded",
            containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
          },
        },
      }),
      onPodLogs: () => ({
        body: [
          '{"Action":"run","Package":"example/a","Test":"TestOK"}',
          '{"Action":"pass","Package":"example/a","Test":"TestOK","Elapsed":0.01}',
          '{"Action":"pass","Package":"example/a","Elapsed":0.02}',
        ].join("\n"),
      }),
    });
    try {
      process.env.K8S_API_URL = protoMock.apiUrl;
      const protoRes = await executeInSandbox({
        language: "go",
        mode: "k8s",
        testNameFilter: "constructor",
        workspaceFiles: [
          { path: "go.mod", content: "module example\n\ngo 1.22\n", readOnly: true },
          { path: "a/a.go", content: "package a\n", readOnly: false },
        ],
        testFiles: [{ path: "a/a_test.go", content: "package a\n", readOnly: true }],
      });
      expect(protoRes.status).toBe("ERROR");
      expect(protoRes.stderr).toContain('No test matched exact filter "constructor"');
    } finally {
      await protoMock.close();
    }

    // K8s Pod env transports Python/TS filters losslessly via ASCII AIS_TEST_FILTER_JSON and fails closed on mismatched returned case IDs
    const mismatchMock = await startMockK8sServer({
      onPodGet: () => ({
        body: {
          status: {
            phase: "Succeeded",
            containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
          },
        },
      }),
      onPodLogs: (_podName, marker) => ({
        body: `${marker}${JSON.stringify({
          passed: 1,
          total: 1,
          cases: [{ name: "_ais_test_0_test_a_py.T.test_value\ufffd", passed: true, durationMs: 1 }],
          loadErrors: [],
        })}\n`,
      }),
    });
    try {
      process.env.K8S_API_URL = mismatchMock.apiUrl;
      const requestedId = "_ais_test_0_test_a_py.T.test_café_\ud800";
      const mismatchRes = await executeInSandbox({
        language: "python",
        mode: "k8s",
        testNameFilter: requestedId,
        workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
        testFiles: [{ path: "tests/test_a.py", content: "import unittest\n", readOnly: true }],
      });
      expect(mismatchRes.status).toBe("ERROR");
      expect(mismatchRes.stderr).toContain("did not match exact filter");
      const container = (mismatchMock.createdPods[0].spec.containers as Array<Record<string, unknown>>)[0];
      const envList = container.env as Array<{ name: string; value: string }>;
      const filterJsonEnv = envList.find((e) => e.name === "AIS_TEST_FILTER_JSON");
      expect(JSON.parse(filterJsonEnv?.value ?? "")).toBe(requestedId);
      expect(/^[\x20-\x7e]+$/.test(filterJsonEnv?.value ?? "")).toBe(true);
      expect(envList.find((e) => e.name === "AIS_TEST_FILTER")).toBeUndefined();
    } finally {
      await mismatchMock.close();
    }

    // K8s executor rejects Node bare-filter delimiter-in-name suffix spoof & Python prefixed full-ID spoof
    for (const spoof of [
      {
        language: "typescript" as const,
        filter: "test_ok",
        returned: "tests/a.test.ts::other::test_ok",
        testFile: { path: "tests/a.test.ts", content: 'import test from "node:test";\n', readOnly: true },
      },
      {
        language: "python" as const,
        filter: "_ais_test_0_tests_test_a_py.T.test_value",
        returned: "extra._ais_test_0_tests_test_a_py.T.test_value",
        testFile: { path: "tests/test_a.py", content: "import unittest\n", readOnly: true },
      },
    ]) {
      const spoofIdMock = await startMockK8sServer({
        onPodGet: () => ({
          body: {
            status: {
              phase: "Succeeded",
              containerStatuses: [{ state: { terminated: { exitCode: 0 } } }],
            },
          },
        }),
        onPodLogs: (_podName, marker) => ({
          body: `${marker}${JSON.stringify({
            passed: 1,
            total: 1,
            cases: [{ name: spoof.returned, passed: true, durationMs: 1 }],
            loadErrors: [],
          })}\n`,
        }),
      });
      try {
        process.env.K8S_API_URL = spoofIdMock.apiUrl;
        const r = await executeInSandbox({
          language: spoof.language,
          mode: "k8s",
          testNameFilter: spoof.filter,
          workspaceFiles: [{ path: "app.txt", content: "x\n", readOnly: false }],
          testFiles: [spoof.testFile],
        });
        expect(r.status).toBe("ERROR");
        expect(r.stderr).toContain("did not match exact filter");
      } finally {
        await spoofIdMock.close();
      }
    }

    // K8s executor end-to-end with real Python runner fails closed on shorthand ambiguity involving encoded (`ais-u:`) siblings
    const { execFileSync } = await import("node:child_process");
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const pyAmbigSrc = [
      "import unittest",
      "class A(unittest.TestCase):",
      '    def id(self): return "test_ok"',
      "    def test_ok(self): pass",
      "class B(unittest.TestCase):",
      '    def test_ok(self): self.fail("B failed")',
      'B.__module__ = "ais-u:generated"',
      'B.__qualname__ = "A"',
    ].join("\n");
    for (const shorthand of ["test_ok", "A.test_ok"]) {
      let realExit = 1;
      let realOut = "";
      const k8sAmbigMock = await startMockK8sServer({
        onPodGet: () => ({
          body: {
            status: {
              phase: "Failed",
              containerStatuses: [{ state: { terminated: { exitCode: realExit } } }],
            },
          },
        }),
        onPodLogs: (_podName, marker) => {
          const td = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "ais-k8s-ambig-"));
          try {
            fsMod.mkdirSync(pathMod.join(td, "tests"), { recursive: true });
            fsMod.writeFileSync(pathMod.join(td, "tests/test_a.py"), pyAmbigSrc);
            fsMod.writeFileSync(
              pathMod.join(td, "_ais_runner.py"),
              buildPythonRunnerScript(marker!, ["tests/test_a.py"])
            );
            const podEnv = (
              k8sAmbigMock.createdPods[0].spec.containers as Array<{ env: Array<{ name: string; value: string }> }>
            )[0].env;
            const fj = podEnv.find((e) => e.name === "AIS_TEST_FILTER_JSON")?.value;
            try {
              realOut = execFileSync("python3", ["-I", "_ais_runner.py"], {
                cwd: td,
                encoding: "utf8",
                env: { PATH: process.env.PATH, AIS_TEST_FILTER_JSON: fj },
              });
              realExit = 0;
            } catch (err: unknown) {
              const e = err as { status?: number; stdout?: string };
              realExit = e.status ?? 1;
              realOut = e.stdout ?? "";
            }
          } finally {
            fsMod.rmSync(td, { recursive: true, force: true });
          }
          return { body: realOut };
        },
      });
      try {
        process.env.K8S_API_URL = k8sAmbigMock.apiUrl;
        const kr = await executeInSandbox({
          language: "python",
          mode: "k8s",
          testNameFilter: shorthand,
          workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
          testFiles: [{ path: "tests/test_a.py", content: pyAmbigSrc, readOnly: true }],
        });
        expect(kr.status).toBe("ERROR");
        expect(kr.passedCount).toBe(0);
        expect(kr.stderr).toContain("Ambiguous shorthand filter");
      } finally {
        await k8sAmbigMock.close();
      }
    }
  });

  it("retries up to 2 transient Pod-poll socket drops, enforces container overtime timeout, and returns UNAVAILABLE after exactly 3 consecutive drops", async () => {
    const t0 = new Date("2026-12-28T10:00:00.000Z");

    // 1. Two transient socket resets followed by Succeeded within timeout (11s <= 12s) -> PASSED
    let recoverPolls = 0;
    const recoverMock = await startMockK8sServer({
      onPodGet: (_podName, pollCount) => {
        recoverPolls = pollCount;
        if (pollCount <= 2) return { dropSocket: true };
        return {
          body: {
            status: {
              phase: "Succeeded",
              containerStatuses: [
                {
                  state: {
                    terminated: {
                      exitCode: 0,
                      startedAt: t0.toISOString(),
                      finishedAt: new Date(t0.getTime() + 11_000).toISOString(),
                    },
                  },
                },
              ],
            },
          },
        };
      },
      onPodLogs: (_podName, marker) => ({
        body: `${marker}${JSON.stringify({
          passed: 1,
          total: 1,
          cases: [{ name: "test_ok", passed: true }],
        })}\n`,
      }),
    });
    try {
      process.env.K8S_API_URL = recoverMock.apiUrl;
      const recovered = await executeInSandbox({
        language: "python",
        mode: "k8s",
        timeoutMs: 12_000,
        workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
        testFiles: [{ path: "tests/test_a.py", content: "", readOnly: true }],
      });
      expect(recovered.status).toBe("PASSED");
      expect(recovered.passedCount).toBe(1);
      expect(recoverPolls).toBe(3);
    } finally {
      await recoverMock.close();
    }

    // 2. Two transient socket resets followed by Succeeded AFTER overtime (14s whole-sec > 12s, and 12.6s sub-sec > 12s) -> TIMEOUT
    for (const [label, startedAt, finishedAt, timeoutMs, expectedStatus] of [
      [
        "14s whole-sec exceeds 12s limit",
        "2026-12-28T10:00:00Z",
        "2026-12-28T10:00:14Z",
        12_000,
        "TIMEOUT",
      ],
      [
        "12.6s sub-second exceeds 12s limit",
        "2026-12-28T10:00:00.000Z",
        "2026-12-28T10:00:12.600Z",
        12_000,
        "TIMEOUT",
      ],
      [
        "1.3s run rounded across 2 whole-sec boundaries stays PASSED under 1.5s limit",
        "2026-12-28T10:00:00Z",
        "2026-12-28T10:00:02Z",
        1_500,
        "PASSED",
      ],
    ] as const) {
      const overtimeMock = await startMockK8sServer({
        onPodGet: (_podName, pollCount) => {
          if (pollCount <= 2) return { dropSocket: true };
          return {
            body: {
              status: {
                phase: "Succeeded",
                containerStatuses: [
                  {
                    state: {
                      terminated: {
                        exitCode: 0,
                        startedAt,
                        finishedAt,
                      },
                    },
                  },
                ],
              },
            },
          };
        },
        onPodLogs: (_podName, marker) => ({
          body: `${marker}${JSON.stringify({
            passed: 1,
            total: 1,
            cases: [{ name: "test_timing", passed: true }],
          })}\n`,
        }),
      });
      try {
        process.env.K8S_API_URL = overtimeMock.apiUrl;
        const timingRes = await executeInSandbox({
          language: "python",
          mode: "k8s",
          timeoutMs,
          workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
          testFiles: [{ path: "tests/test_a.py", content: "", readOnly: true }],
        });
        expect(timingRes.status, label).toBe(expectedStatus);
        if (expectedStatus === "TIMEOUT") {
          expect(timingRes.exitCode, label).toBe(124);
        }
      } finally {
        await overtimeMock.close();
      }
    }

    // 3. Controlled-clock deadline boundary checks (each fails if its guard is removed):
    //    (a) Final status refresh at deadline recovers PASSED even after a transient 503 error
    let fakeNow = Date.parse("2026-12-28T10:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const finalRefreshMock = await startMockK8sServer({
        onPodGet: (_podName, pollCount) => {
          if (pollCount === 1) {
            fakeNow = Date.parse("2026-12-28T10:00:00.090Z");
            return {
              body: {
                status: {
                  phase: "Running",
                  containerStatuses: [
                    { state: { running: { startedAt: "2026-12-28T10:00:00.000Z" } } },
                  ],
                },
              },
            };
          }
          if (pollCount === 2) {
            fakeNow = Date.parse("2026-12-28T10:00:00.120Z");
            return { status: 503, body: { message: "transient api error" } };
          }
          // Poll 3 is the final deadline refresh after execDeadline (100ms) has passed
          fakeNow = Date.parse("2026-12-28T10:00:00.150Z");
          return {
            body: {
              status: {
                phase: "Succeeded",
                containerStatuses: [
                  {
                    state: {
                      terminated: {
                        exitCode: 0,
                        startedAt: "2026-12-28T10:00:00.000Z",
                        finishedAt: "2026-12-28T10:00:00.095Z",
                      },
                    },
                  },
                ],
              },
            },
          };
        },
        onPodLogs: (_podName, marker) => ({
          body: `${marker}${JSON.stringify({
            passed: 1,
            total: 1,
            cases: [{ name: "test_within_budget", passed: true }],
          })}\n`,
        }),
      });
      try {
        process.env.K8S_API_URL = finalRefreshMock.apiUrl;
        const withinBudget = await executeInSandbox({
          language: "python",
          mode: "k8s",
          timeoutMs: 100,
          workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
          testFiles: [{ path: "tests/test_a.py", content: "", readOnly: true }],
        });
        expect(withinBudget.status).toBe("PASSED");
      } finally {
        await finalRefreshMock.close();
      }

      // (b) Same-clock whole-second overtime under fractional budget: 3000ms span >= 1500ms + 1000ms -> TIMEOUT
      fakeNow = Date.parse("2026-12-28T10:00:00.000Z");
      const fracOvertimeMock = await startMockK8sServer({
        onPodGet: (_podName, pollCount) => {
          if (pollCount === 1) {
            fakeNow = Date.parse("2026-12-28T10:00:00.100Z");
            return {
              body: {
                status: {
                  phase: "Running",
                  containerStatuses: [
                    { state: { running: { startedAt: "2026-12-28T10:00:00Z" } } },
                  ],
                },
              },
            };
          }
          fakeNow = Date.parse("2026-12-28T10:00:03.050Z");
          return {
            body: {
              status: {
                phase: "Succeeded",
                containerStatuses: [
                  {
                    state: {
                      terminated: {
                        exitCode: 0,
                        startedAt: "2026-12-28T10:00:00Z",
                        finishedAt: "2026-12-28T10:00:03Z",
                      },
                    },
                  },
                ],
              },
            },
          };
        },
        onPodLogs: (_podName, marker) => ({
          body: `${marker}${JSON.stringify({
            passed: 1,
            total: 1,
            cases: [{ name: "test_overtime", passed: true }],
          })}\n`,
        }),
      });
      try {
        process.env.K8S_API_URL = fracOvertimeMock.apiUrl;
        const fracOvertime = await executeInSandbox({
          language: "python",
          mode: "k8s",
          timeoutMs: 1_500,
          workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
          testFiles: [{ path: "tests/test_a.py", content: "", readOnly: true }],
        });
        expect(fracOvertime.status).toBe("TIMEOUT");
        expect(fracOvertime.exitCode).toBe(124);
      } finally {
        await fracOvertimeMock.close();
      }

      // (c) Worker clock +250ms ahead of web Pod with delayed status delivery on BOTH fractional-second
      //     (1,450ms run under 1,500ms budget -> 00Z..02Z) and whole-second (11.95s under 12s -> 00Z..12Z)
      //     budgets stays PASSED because overtime checks rely strictly on same-clock worker timestamps.
      for (const skewCase of [
        {
          label: "fractional 1,450ms run under 1,500ms budget with +250ms skew",
          timeoutMs: 1_500,
          startNow: "2026-12-28T10:00:00.400Z",
          runningNow: "2026-12-28T10:00:00.450Z",
          terminatedNow: "2026-12-28T10:00:02.150Z",
          startedAt: "2026-12-28T10:00:00Z",
          finishedAt: "2026-12-28T10:00:02Z",
        },
        {
          label: "whole-second 11.95s run under 12s budget with +250ms skew",
          timeoutMs: 12_000,
          startNow: "2026-12-28T09:59:59.800Z",
          runningNow: "2026-12-28T09:59:59.850Z",
          terminatedNow: "2026-12-28T10:00:11.950Z",
          startedAt: "2026-12-28T10:00:00Z",
          finishedAt: "2026-12-28T10:00:12Z",
        },
      ]) {
        fakeNow = Date.parse(skewCase.startNow);
        const skewMock = await startMockK8sServer({
          onPodGet: (_podName, pollCount) => {
            if (pollCount === 1) {
              fakeNow = Date.parse(skewCase.runningNow);
              return {
                body: {
                  status: {
                    phase: "Running",
                    containerStatuses: [
                      { state: { running: { startedAt: skewCase.startedAt } } },
                    ],
                  },
                },
              };
            }
            fakeNow = Date.parse(skewCase.terminatedNow);
            return {
              body: {
                status: {
                  phase: "Succeeded",
                  containerStatuses: [
                    {
                      state: {
                        terminated: {
                          exitCode: 0,
                          startedAt: skewCase.startedAt,
                          finishedAt: skewCase.finishedAt,
                        },
                      },
                    },
                  ],
                },
              },
            };
          },
          onPodLogs: (_podName, marker) => ({
            body: `${marker}${JSON.stringify({
              passed: 1,
              total: 1,
              cases: [{ name: "test_skew_ok", passed: true }],
            })}\n`,
          }),
        });
        try {
          process.env.K8S_API_URL = skewMock.apiUrl;
          const skewRes = await executeInSandbox({
            language: "python",
            mode: "k8s",
            timeoutMs: skewCase.timeoutMs,
            workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
            testFiles: [{ path: "tests/test_a.py", content: "", readOnly: true }],
          });
          expect(skewRes.status, skewCase.label).toBe("PASSED");
        } finally {
          await skewMock.close();
        }
      }
    } finally {
      nowSpy.mockRestore();
    }

    // 4. Exactly 3 consecutive socket resets -> returns UNAVAILABLE and cleans up Pod + ConfigMap
    let failPolls = 0;
    const failMock = await startMockK8sServer({
      onPodGet: (_podName, pollCount) => {
        failPolls = pollCount;
        return { dropSocket: true };
      },
    });
    try {
      process.env.K8S_API_URL = failMock.apiUrl;
      const unavailable = await executeInSandbox({
        language: "python",
        mode: "k8s",
        timeoutMs: 5_000,
        workspaceFiles: [{ path: "app.py", content: "x = 1\n", readOnly: false }],
        testFiles: [{ path: "tests/test_a.py", content: "", readOnly: true }],
      });
      expect(unavailable.status).toBe("UNAVAILABLE");
      expect(failPolls).toBe(3);
      expect(unavailable.stderr).toContain("Kubernetes API network error while polling sandbox Pod");
      expect(failMock.deletedResources.length).toBe(2);
    } finally {
      await failMock.close();
    }
  });
});
