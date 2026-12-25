import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { Language } from "@ais/shared";
import { parseGoTestJsonOutput, parseMarkerOutput } from "./runners.ts";
import type { SandboxExecutionResult } from "./types.ts";

const SA_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const SA_CA_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
const MAX_OUTPUT_BYTES = 65_536;
const HALF_OUTPUT_BYTES = 32_768;

const K8S_IMAGES: Record<Language, string> = {
  python: process.env.SANDBOX_IMAGE_PYTHON || "python:3.12-alpine",
  typescript: process.env.SANDBOX_IMAGE_TYPESCRIPT || "node:22-alpine",
  go: process.env.SANDBOX_IMAGE_GO || "golang:1.23-alpine",
};

const INFRA_WAITING_REASONS = new Set([
  "ErrImagePull",
  "ImagePullBackOff",
  "InvalidImageName",
  "CreateContainerConfigError",
  "CreateContainerError",
  "RunContainerError",
  "StartError",
]);

const INFRA_TERMINATED_REASONS = new Set([
  "StartError",
  "ContainerCannotRun",
  "CreateContainerError",
]);

export interface K8sConnectionConfig {
  apiUrl: string;
  token: string;
  ca?: string;
  namespace: string;
}

export function resolveK8sConfig(): K8sConnectionConfig | null {
  const namespace = process.env.K8S_SANDBOX_NAMESPACE || "ais-sandbox";
  if (process.env.K8S_API_URL) {
    return {
      apiUrl: process.env.K8S_API_URL.replace(/\/+$/, ""),
      token: process.env.K8S_BEARER_TOKEN || "",
      ca: process.env.K8S_CA_CERT || undefined,
      namespace,
    };
  }
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port =
    process.env.KUBERNETES_SERVICE_PORT_HTTPS || process.env.KUBERNETES_SERVICE_PORT || "443";
  if (!host) return null;
  try {
    const token = fs.readFileSync(SA_TOKEN_PATH, "utf8").trim();
    const ca = fs.existsSync(SA_CA_PATH) ? fs.readFileSync(SA_CA_PATH, "utf8") : undefined;
    const formattedHost = host.includes(":") ? `[${host}]` : host;
    return {
      apiUrl: `https://${formattedHost}:${port}`,
      token,
      ca,
      namespace,
    };
  } catch {
    return null;
  }
}

export function isK8sSandboxConfigured(): boolean {
  return resolveK8sConfig() !== null;
}

function buildTarHeader(params: {
  name: string;
  prefix?: string;
  size: number;
  typeflag: "0" | "x";
}): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(params.name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(params.size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write(
    Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0",
    136,
    12,
    "ascii"
  );
  header.fill(0x20, 148, 156);
  header.write(params.typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (params.prefix) {
    header.write(params.prefix, 345, 155, "utf8");
  }
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

function formatPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let totalLen = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const candidate = `${totalLen}${body}`;
    const actualLen = Buffer.byteLength(candidate, "utf8");
    if (actualLen === totalLen) {
      return Buffer.from(candidate, "utf8");
    }
    totalLen = actualLen;
  }
}

/**
 * Creates a POSIX ustar/PAX tar archive buffer from relative file entries.
 * Emits a POSIX PAX extended header ('x') for paths > 100 bytes or non-ASCII so
 * 101–200 char workspace paths never truncate.
 */
export function buildTarBuffer(entries: Array<{ path: string; content: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx];
    const nameBuf = Buffer.from(entry.path, "utf8");
    const dataBuf = Buffer.from(entry.content, "utf8");
    const needsPax = nameBuf.length > 100 || /[^\x20-\x7e]/.test(entry.path);

    let ustarName = entry.path;
    let ustarPrefix = "";

    if (needsPax) {
      const paxData = formatPaxRecord("path", entry.path);
      const paxHeader = buildTarHeader({
        name: `PaxHeaders.0/file_${idx}`,
        size: paxData.length,
        typeflag: "x",
      });
      blocks.push(paxHeader, paxData);
      const paxPad = (512 - (paxData.length % 512)) % 512;
      if (paxPad > 0) blocks.push(Buffer.alloc(paxPad, 0));
      ustarName = `pax_entry_${idx}`;
    } else if (nameBuf.length > 100) {
      const slash = entry.path.lastIndexOf("/");
      if (slash > 0 && slash <= 155) {
        ustarPrefix = entry.path.slice(0, slash);
        ustarName = entry.path.slice(slash + 1);
      }
    }

    blocks.push(
      buildTarHeader({
        name: ustarName,
        prefix: ustarPrefix,
        size: dataBuf.length,
        typeflag: "0",
      })
    );

    if (dataBuf.length > 0) {
      blocks.push(dataBuf);
      const pad = (512 - (dataBuf.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

/**
 * Truncates noisy combined Pod logs while preserving BOTH head and tail so
 * the structured `__AIS_RESULT_<nonce>__:` marker emitted at the end of stdout
 * is never lost to verbose candidate prints.
 */
export function preserveHeadAndTailOutput(raw: string, maxBytes = MAX_OUTPUT_BYTES): string {
  if (raw.length <= maxBytes) return raw;
  const half = Math.floor(maxBytes / 2);
  const head = raw.slice(0, half);
  const tail = raw.slice(raw.length - half);
  return `${head}\n...[middle output truncated]...\n${tail}`;
}

interface K8sHttpResponse {
  status: number;
  body: string;
}

function k8sRequest(
  cfg: K8sConnectionConfig,
  method: "GET" | "POST" | "DELETE",
  apiPath: string,
  bodyObj?: unknown,
  timeoutMs = 10_000,
  preserveTail = false
): Promise<K8sHttpResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(`${cfg.apiUrl}${apiPath}`);
    const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined;
    const isHttps = target.protocol === "https:";
    const transport = isHttps ? https : http;

    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        ca: isHttps && cfg.ca ? cfg.ca : undefined,
        headers: {
          Accept: "application/json",
          ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const capBytes = preserveTail ? 2 * 1024 * 1024 : MAX_OUTPUT_BYTES * 2;
        res.on("data", (chunk: Buffer) => {
          if (totalBytes < capBytes) {
            chunks.push(chunk);
            totalBytes += chunk.length;
          } else if (preserveTail) {
            // Keep rolling tail chunks if stream is huge (>2MB)
            chunks.push(chunk);
            if (chunks.length > 64) {
              // Keep first chunk (head) and last 32 chunks (tail)
              chunks.splice(1, chunks.length - 33);
            }
          }
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: text });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("Kubernetes API request timed out"));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function executeInK8sPod(params: {
  language: Language;
  files: Array<{ path: string; content: string }>;
  resultMarker: string;
  safeFilter?: string;
  goRegex?: string;
  timeoutMs: number;
  startupTimeoutMs?: number;
}): Promise<SandboxExecutionResult> {
  const startedAt = Date.now();
  const cfg = resolveK8sConfig();
  if (!cfg) {
    return {
      status: "UNAVAILABLE",
      sandboxMode: "K8S_POD",
      passedCount: 0,
      totalCount: 0,
      exitCode: 127,
      durationMs: Date.now() - startedAt,
      stdout: "",
      stderr:
        "Kubernetes sandbox mode requested but cluster credentials (KUBERNETES_SERVICE_HOST / K8S_API_URL) are not available.",
      testCases: [],
    };
  }

  // Use an independent random Pod/ConfigMap suffix distinct from resultMarker's runNonce
  // so candidate code reading os.hostname() can never discover the result marker nonce.
  const podId = crypto.randomBytes(6).toString("hex");
  const runName = `ais-run-${podId}`;
  const nsEncoded = encodeURIComponent(cfg.namespace);
  const tarBase64 = buildTarBuffer(params.files).toString("base64");
  const image = K8S_IMAGES[params.language];
  const startupTimeoutMs =
    params.startupTimeoutMs ??
    (Number(process.env.K8S_SANDBOX_STARTUP_TIMEOUT_MS) || Math.max(20_000, params.timeoutMs));

  const execCommand =
    params.language === "python"
      ? "tar -xf /bundle/workspace.tar -C /work && cd /work && exec python3 _ais_runner.py"
      : params.language === "typescript"
        ? "tar -xf /bundle/workspace.tar -C /work && cd /work && exec node --experimental-strip-types _ais_runner.mjs"
        : params.safeFilter
          ? 'tar -xf /bundle/workspace.tar -C /work && cd /work && exec go test -json -run "$AIS_GO_RUN_REGEX" ./...'
          : "tar -xf /bundle/workspace.tar -C /work && cd /work && exec go test -json ./...";

  const envVars: Array<{ name: string; value: string }> = [
    { name: "HOME", value: "/work" },
    { name: "TMPDIR", value: "/work" },
    { name: "GOCACHE", value: "/work/.gocache" },
    { name: "GOPATH", value: "/work/.gopath" },
    { name: "PYTHONDONTWRITEBYTECODE", value: "1" },
    { name: "NODE_NO_WARNINGS", value: "1" },
  ];
  if (params.safeFilter) {
    envVars.push({ name: "AIS_TEST_FILTER", value: params.safeFilter });
  }
  if (params.goRegex) {
    envVars.push({ name: "AIS_GO_RUN_REGEX", value: params.goRegex });
  }

  // Give Go enough ephemeral storage/memory/CPU for compilation without breaking isolation
  const isGo = params.language === "go";
  const workSizeLimit = isGo ? "256Mi" : "64Mi";
  const memLimit = isGo ? "512Mi" : "256Mi";
  const cpuLimit = isGo ? "1000m" : "500m";

  let cmCreated = false;
  let podCreated = false;

  try {
    const cmRes = await k8sRequest(cfg, "POST", `/api/v1/namespaces/${nsEncoded}/configmaps`, {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: runName,
        namespace: cfg.namespace,
        labels: {
          "app.kubernetes.io/name": "ai-coding-studio",
          "app.kubernetes.io/component": "sandbox-bundle",
          "ais.run/managed": "true",
        },
      },
      binaryData: {
        "workspace.tar": tarBase64,
      },
    });
    if (cmRes.status < 200 || cmRes.status >= 300) {
      return {
        status: "UNAVAILABLE",
        sandboxMode: "K8S_POD",
        passedCount: 0,
        totalCount: 0,
        exitCode: 125,
        durationMs: Date.now() - startedAt,
        stdout: "",
        stderr: `Failed to create sandbox ConfigMap in namespace "${cfg.namespace}" (HTTP ${cmRes.status}).`,
        testCases: [],
      };
    }
    cmCreated = true;

    const podSpec = {
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: runName,
        namespace: cfg.namespace,
        labels: {
          "app.kubernetes.io/name": "ai-coding-studio",
          "app.kubernetes.io/component": "sandbox-runner",
          "ais.run/managed": "true",
        },
      },
      spec: {
        restartPolicy: "Never",
        automountServiceAccountToken: false,
        activeDeadlineSeconds: Math.max(
          20,
          Math.ceil((startupTimeoutMs + params.timeoutMs) / 1000) + 10
        ),
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 65532,
          runAsGroup: 65532,
          fsGroup: 65532,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [
          {
            name: "runner",
            image,
            imagePullPolicy: "IfNotPresent",
            command: ["sh", "-c", execCommand],
            workingDir: "/work",
            env: envVars,
            securityContext: {
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              capabilities: { drop: ["ALL"] },
            },
            resources: {
              requests: { cpu: "100m", memory: "128Mi" },
              limits: {
                cpu: cpuLimit,
                memory: memLimit,
                "ephemeral-storage": workSizeLimit,
              },
            },
            volumeMounts: [
              { name: "work", mountPath: "/work" },
              { name: "bundle", mountPath: "/bundle", readOnly: true },
            ],
          },
        ],
        volumes: [
          { name: "work", emptyDir: { sizeLimit: workSizeLimit } },
          { name: "bundle", configMap: { name: runName } },
        ],
      },
    };

    const podRes = await k8sRequest(cfg, "POST", `/api/v1/namespaces/${nsEncoded}/pods`, podSpec);
    if (podRes.status < 200 || podRes.status >= 300) {
      return {
        status: "UNAVAILABLE",
        sandboxMode: "K8S_POD",
        passedCount: 0,
        totalCount: 0,
        exitCode: 125,
        durationMs: Date.now() - startedAt,
        stdout: "",
        stderr: `Failed to create sandbox Pod in namespace "${cfg.namespace}" (HTTP ${podRes.status}).`,
        testCases: [],
      };
    }
    podCreated = true;

    const startupDeadline = startedAt + startupTimeoutMs;
    let execDeadline: number | null = null;
    let phase = "Pending";
    let podReason = "";
    let podMessage = "";
    let terminatedExitCode = 1;
    let terminatedReason = "";
    let infraError: string | null = null;
    let consecutiveApiErrors = 0;

    while (true) {
      const now = Date.now();
      if (execDeadline === null && now >= startupDeadline) {
        infraError = `Sandbox Pod remained in "${phase}" state past startup deadline (${startupTimeoutMs}ms).`;
        break;
      }
      if (execDeadline !== null && now >= execDeadline) {
        if (consecutiveApiErrors > 0) {
          infraError =
            "Kubernetes API failed while polling sandbox Pod before the execution deadline.";
        }
        break;
      }

      const statusRes = await k8sRequest(
        cfg,
        "GET",
        `/api/v1/namespaces/${nsEncoded}/pods/${encodeURIComponent(runName)}`
      );

      if (statusRes.status === 404) {
        infraError = "Sandbox Pod disappeared or was externally deleted during execution (HTTP 404).";
        break;
      }
      if (statusRes.status < 200 || statusRes.status >= 300) {
        consecutiveApiErrors++;
        if (consecutiveApiErrors >= 3 || now >= (execDeadline ?? startupDeadline)) {
          infraError = `Kubernetes API returned HTTP ${statusRes.status} while polling sandbox Pod.`;
          break;
        }
        await sleep(Math.min(200, Math.max(25, (execDeadline ?? startupDeadline) - Date.now())));
        continue;
      }

      consecutiveApiErrors = 0;
      const pod = JSON.parse(statusRes.body) as {
        status?: {
          phase?: string;
          reason?: string;
          message?: string;
          conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string }>;
          containerStatuses?: Array<{
            state?: {
              running?: { startedAt?: string };
              waiting?: { reason?: string; message?: string };
              terminated?: { exitCode?: number; reason?: string; message?: string };
            };
          }>;
        };
      };

      phase = pod.status?.phase ?? "Pending";
      podReason = pod.status?.reason ?? "";
      podMessage = pod.status?.message ?? "";
      const cState = pod.status?.containerStatuses?.[0]?.state;

      // Detect immediate unschedulable cluster condition while Pending
      const unschedulable = pod.status?.conditions?.find(
        (c) => c.type === "PodScheduled" && c.status === "False" && c.reason === "Unschedulable"
      );
      if (phase === "Pending" && unschedulable) {
        infraError = `Sandbox Pod is unschedulable: ${unschedulable.message || "insufficient cluster capacity"}`;
        break;
      }

      const waitReason = cState?.waiting?.reason;
      if (waitReason && INFRA_WAITING_REASONS.has(waitReason)) {
        infraError = `Sandbox Pod failed to start (${waitReason}): ${cState?.waiting?.message || image}`;
        break;
      }

      // Start execution timeout clock only once container actually begins Running
      if (execDeadline === null && (phase === "Running" || Boolean(cState?.running))) {
        execDeadline = Date.now() + params.timeoutMs;
      }

      if (phase === "Succeeded" || phase === "Failed" || cState?.terminated) {
        terminatedExitCode = cState?.terminated?.exitCode ?? (phase === "Succeeded" ? 0 : 1);
        terminatedReason = cState?.terminated?.reason ?? podReason;
        if (INFRA_TERMINATED_REASONS.has(terminatedReason)) {
          infraError = `Sandbox container failed to start (${terminatedReason}): ${cState?.terminated?.message || image}`;
        } else if (podReason === "Evicted") {
          const isEphemeralStorageLimit = /ephemeral-storage|local storage/i.test(podMessage);
          if (!isEphemeralStorageLimit) {
            infraError = `Sandbox Pod was evicted by cluster node pressure: ${podMessage || "Evicted"}`;
          }
        }
        break;
      }

      const activeDeadline = execDeadline ?? startupDeadline;
      await sleep(Math.min(200, Math.max(25, activeDeadline - Date.now())));
    }

    const durationMs = Date.now() - startedAt;

    if (infraError) {
      return {
        status: "UNAVAILABLE",
        sandboxMode: "K8S_POD",
        passedCount: 0,
        totalCount: 0,
        exitCode: 125,
        durationMs,
        stdout: "",
        stderr: infraError,
        testCases: [],
      };
    }

    const timedOut =
      (phase !== "Succeeded" &&
        phase !== "Failed" &&
        execDeadline !== null &&
        Date.now() >= execDeadline) ||
      terminatedReason === "DeadlineExceeded";

    // Read container logs (preserve both head and tail so result marker is never lost)
    let combinedLogs = "";
    let logFetchFailed = false;
    try {
      const logRes = await k8sRequest(
        cfg,
        "GET",
        `/api/v1/namespaces/${nsEncoded}/pods/${encodeURIComponent(runName)}/log?container=runner`,
        undefined,
        10_000,
        true
      );
      if (logRes.status >= 200 && logRes.status < 300) {
        combinedLogs = preserveHeadAndTailOutput(logRes.body, MAX_OUTPUT_BYTES);
      } else {
        logFetchFailed = true;
      }
    } catch {
      logFetchFailed = true;
    }

    if (timedOut) {
      return {
        status: "TIMEOUT",
        sandboxMode: "K8S_POD",
        passedCount: 0,
        totalCount: 0,
        exitCode: 124,
        durationMs,
        stdout: combinedLogs.trim(),
        stderr: `Execution timed out after ${params.timeoutMs}ms.`,
        testCases: [],
      };
    }

    if (
      terminatedReason === "OOMKilled" ||
      terminatedExitCode === 137 ||
      (podReason === "Evicted" && /ephemeral-storage|local storage/i.test(podMessage))
    ) {
      return {
        status: "TIMEOUT",
        sandboxMode: "K8S_POD",
        passedCount: 0,
        totalCount: 0,
        exitCode: 137,
        durationMs,
        stdout: "",
        stderr: [
          "Execution terminated due to container memory/resource limit (exit code 137).",
          combinedLogs.trim() || podMessage,
        ]
          .filter(Boolean)
          .join("\n"),
        testCases: [],
      };
    }

    if (logFetchFailed) {
      return {
        status: "UNAVAILABLE",
        sandboxMode: "K8S_POD",
        passedCount: 0,
        totalCount: 0,
        exitCode: 125,
        durationMs,
        stdout: "",
        stderr: "Failed to retrieve sandbox Pod logs from Kubernetes API.",
        testCases: [],
      };
    }

    if (params.language === "go") {
      const parsed = parseGoTestJsonOutput(combinedLogs);
      const exactGoHit = !params.safeFilter || parsed.cases.some((c) => c.name === params.safeFilter);
      const status =
        parsed.total === 0 || !exactGoHit
          ? "ERROR"
          : parsed.passed === parsed.total && terminatedExitCode === 0
            ? "PASSED"
            : "FAILED";
      const zeroMatchNote =
        (parsed.total === 0 || !exactGoHit) && params.safeFilter
          ? `No test matched exact filter "${params.safeFilter}".`
          : "";
      return {
        status,
        sandboxMode: "K8S_POD",
        passedCount: parsed.passed,
        totalCount: parsed.total,
        exitCode: terminatedExitCode,
        durationMs,
        stdout: parsed.cleanedStdout,
        stderr: zeroMatchNote,
        testCases: parsed.cases,
      };
    }

    const parsed = parseMarkerOutput(combinedLogs, params.resultMarker);
    if (!parsed) {
      return {
        status: "ERROR",
        sandboxMode: "K8S_POD",
        passedCount: 0,
        totalCount: 0,
        exitCode: terminatedExitCode,
        durationMs,
        stdout: combinedLogs.trim(),
        stderr: "Runner did not produce structured test output.",
        testCases: [],
      };
    }

    const status =
      parsed.total === 0
        ? "ERROR"
        : parsed.passed === parsed.total && terminatedExitCode === 0
          ? "PASSED"
          : "FAILED";
    const zeroMatchNote =
      parsed.total === 0 && params.safeFilter
        ? `No test matched exact filter "${params.safeFilter}".`
        : "";

    return {
      status,
      sandboxMode: "K8S_POD",
      passedCount: parsed.passed,
      totalCount: parsed.total,
      exitCode: terminatedExitCode,
      durationMs,
      stdout: parsed.cleanedStdout,
      stderr: zeroMatchNote,
      testCases: parsed.cases,
    };
  } catch (err) {
    return {
      status: "UNAVAILABLE",
      sandboxMode: "K8S_POD",
      passedCount: 0,
      totalCount: 0,
      exitCode: 125,
      durationMs: Date.now() - startedAt,
      stdout: "",
      stderr: `Kubernetes sandbox API error: ${err instanceof Error ? err.message : String(err)}`,
      testCases: [],
    };
  } finally {
    const cleanups: Promise<unknown>[] = [];
    if (podCreated) {
      cleanups.push(
        k8sRequest(
          cfg,
          "DELETE",
          `/api/v1/namespaces/${nsEncoded}/pods/${encodeURIComponent(runName)}?gracePeriodSeconds=0`
        ).catch(() => undefined)
      );
    }
    if (cmCreated) {
      cleanups.push(
        k8sRequest(
          cfg,
          "DELETE",
          `/api/v1/namespaces/${nsEncoded}/configmaps/${encodeURIComponent(runName)}`
        ).catch(() => undefined)
      );
    }
    if (cleanups.length > 0) {
      await Promise.all(cleanups);
    }
  }
}

export { HALF_OUTPUT_BYTES };
