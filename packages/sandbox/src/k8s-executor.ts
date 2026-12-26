import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { Language } from "@ais/shared";
import {
  createBoundedOutputCapture,
  encodeFilterJson,
  matchesGoTestFilter,
  matchesGoTestParentFilter,
  matchesStructuredTestFilter,
  parseGoTestFilter,
  parseGoTestJsonOutput,
  parseMarkerOutput,
} from "./runners.ts";
import type { SandboxExecutionResult } from "./types.ts";

const SA_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const SA_CA_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
const MAX_OUTPUT_BYTES = 65_536;
const HALF_OUTPUT_BYTES = 32_768;

export const DEFAULT_SANDBOX_IMAGES: Record<Language, string> = {
  python:
    "python:3.12-alpine@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc",
  typescript:
    "node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400",
  go: "golang:1.23-alpine@sha256:383395b794dffa5b53012a212365d40c8e37109a626ca30d6151c8348d380b5f",
};

export function resolveSandboxImage(language: Language): string {
  if (language === "python") {
    return process.env.SANDBOX_IMAGE_PYTHON?.trim() || DEFAULT_SANDBOX_IMAGES.python;
  }
  if (language === "typescript") {
    return process.env.SANDBOX_IMAGE_TYPESCRIPT?.trim() || DEFAULT_SANDBOX_IMAGES.typescript;
  }
  return process.env.SANDBOX_IMAGE_GO?.trim() || DEFAULT_SANDBOX_IMAGES.go;
}

const INFRA_WAITING_REASONS = new Set([
  "ErrImagePull",
  "ImagePullBackOff",
  "InvalidImageName",
  "CreateContainerConfigError",
  "CreateContainerError",
  "RunContainerError",
  "StartError",
]);

const NODE_PRESSURE_RE = /\bnode was low on resource\b/i;
const CONTAINER_STORAGE_LIMIT_RE =
  /(ephemeral local storage usage exceeds|emptydir volume.*exceeds the limit|exceeded its local ephemeral storage limit|container.*ephemeral-storage.*exceeds)/i;

function isCandidateStorageLimitEviction(podMessage: string): boolean {
  if (NODE_PRESSURE_RE.test(podMessage)) return false;
  return CONTAINER_STORAGE_LIMIT_RE.test(podMessage);
}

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
  const buf = Buffer.from(raw, "utf8");
  if (buf.length <= maxBytes) return raw;
  const marker = "\n...[middle output truncated]...\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  if (budget === 0) return buf.subarray(0, maxBytes).toString("utf8");
  const headBytes = Math.floor(budget / 2);
  const tailBytes = budget - headBytes;
  const head = buf.subarray(0, headBytes).toString("utf8");
  const tail = buf.subarray(buf.length - tailBytes).toString("utf8");
  return `${head}${marker}${tail}`;
}

interface K8sHttpResponse {
  status: number;
  body: string;
  truncated: boolean;
}

function k8sRequest(
  cfg: K8sConnectionConfig,
  method: "GET" | "POST" | "DELETE",
  apiPath: string,
  bodyObj?: unknown,
  timeoutMs = 10_000,
  preserveTail = false,
  markerPrefix?: string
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
        let settled = false;
        const capBytes = preserveTail ? 2 * 1024 * 1024 : MAX_OUTPUT_BYTES * 2;
        const capture = createBoundedOutputCapture(
          capBytes,
          preserveTail ? 64 * 1024 : capBytes,
          preserveTail ? 1024 * 1024 : 0,
          preserveTail ? markerPrefix : undefined
        );
        const finishErr = (err: Error) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        res.on("data", (chunk: Buffer) => {
          capture.push(chunk);
        });
        res.on("error", (err) => finishErr(err));
        res.on("aborted", () => finishErr(new Error("Kubernetes API response aborted")));
        res.on("close", () => {
          if (!settled && !res.complete) {
            finishErr(new Error("Kubernetes API response closed prematurely"));
          }
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            body: capture.toString(),
            truncated: capture.isTruncated(),
          });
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
  goPkgTarget?: string;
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
  const image = resolveSandboxImage(params.language);
  const startupTimeoutMs =
    params.startupTimeoutMs ??
    (Number(process.env.K8S_SANDBOX_STARTUP_TIMEOUT_MS) || Math.max(20_000, params.timeoutMs));

  const goPrep =
    "mkdir -p /work/.tmp /work/.gocache && ([ ! -d /opt/gocache ] || cp -r /opt/gocache/. /work/.gocache/) && tar -xf /bundle/workspace.tar -C /work && cd /work";
  const execCommand =
    params.language === "python"
      ? "mkdir -p /work/.tmp && tar -xf /bundle/workspace.tar -C /work && cd /work && exec python3 -I _ais_runner.py"
      : params.language === "typescript"
        ? "mkdir -p /work/.tmp && tar -xf /bundle/workspace.tar -C /work && cd /work && exec node --experimental-strip-types _ais_runner.mjs"
        : params.safeFilter
          ? `${goPrep} && exec go test -vet=off -json -run "$AIS_GO_RUN_REGEX" "$AIS_GO_PKG"`
          : `${goPrep} && exec go test -vet=off -json ./...`;

  const envVars: Array<{ name: string; value: string }> = [
    { name: "HOME", value: "/work" },
    { name: "TMPDIR", value: "/work/.tmp" },
    { name: "GOCACHE", value: "/work/.gocache" },
    { name: "GOPATH", value: "/work/.gopath" },
    { name: "PYTHONDONTWRITEBYTECODE", value: "1" },
    { name: "NODE_NO_WARNINGS", value: "1" },
  ];
  if (params.safeFilter && params.language !== "go") {
    envVars.push({ name: "AIS_TEST_FILTER_JSON", value: encodeFilterJson(params.safeFilter) });
  }
  if (params.goRegex) {
    envVars.push({ name: "AIS_GO_RUN_REGEX", value: params.goRegex });
  }
  if (params.safeFilter && params.language === "go") {
    envVars.push({ name: "AIS_GO_PKG", value: params.goPkgTarget || "./..." });
  }

  // Give Go enough ephemeral storage/memory/CPU for compilation without breaking isolation
  const isGo = params.language === "go";
  if (isGo) {
    envVars.push({ name: "GOMAXPROCS", value: "2" });
  }
  const workSizeLimit = isGo ? "256Mi" : "64Mi";
  const memLimit = isGo ? "512Mi" : "256Mi";
  const cpuLimit = isGo ? "2000m" : "500m";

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
    let lastUnschedulableMsg: string | null = null;
    let consecutiveApiErrors = 0;

    while (true) {
      const now = Date.now();
      if (execDeadline === null && now >= startupDeadline) {
        infraError = lastUnschedulableMsg
          ? `Sandbox Pod remained unschedulable past startup deadline (${startupTimeoutMs}ms): ${lastUnschedulableMsg}`
          : `Sandbox Pod remained in "${phase}" state past startup deadline (${startupTimeoutMs}ms).`;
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

      // Record unschedulable cluster condition while Pending, but wait until startupDeadline
      // so cloud Cluster Autoscalers have time to provision a node before failing UNAVAILABLE.
      const unschedulable = pod.status?.conditions?.find(
        (c) => c.type === "PodScheduled" && c.status === "False" && c.reason === "Unschedulable"
      );
      if (phase === "Pending" && unschedulable) {
        lastUnschedulableMsg = unschedulable.message || "insufficient cluster capacity";
      } else {
        lastUnschedulableMsg = null;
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
          if (!isCandidateStorageLimitEviction(podMessage)) {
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

    // Read raw container logs first; parse structured results BEFORE applying 64KB display truncation
    let rawLogs = "";
    let combinedLogs = "";
    let logFetchFailed = false;
    let logsTruncated = false;
    try {
      const logRes = await k8sRequest(
        cfg,
        "GET",
        `/api/v1/namespaces/${nsEncoded}/pods/${encodeURIComponent(runName)}/log?container=runner`,
        undefined,
        10_000,
        true,
        params.language === "go" ? undefined : params.resultMarker
      );
      if (logRes.status >= 200 && logRes.status < 300) {
        rawLogs = logRes.body;
        logsTruncated = logRes.truncated;
        combinedLogs = preserveHeadAndTailOutput(rawLogs, MAX_OUTPUT_BYTES);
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
      (podReason === "Evicted" && isCandidateStorageLimitEviction(podMessage))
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
      const parsed = parseGoTestJsonOutput(rawLogs);
      const parsedGoFilter = params.safeFilter ? parseGoTestFilter(params.safeFilter) : null;
      const rootGoTestName =
        parsedGoFilter && !parsedGoFilter.packageName && parsedGoFilter.testName.includes("/")
          ? parsedGoFilter.testName.split("/")[0]
          : null;
      const ownCasePkgs = (key: string): string[] =>
        Object.prototype.hasOwnProperty.call(parsed.casePackages, key)
          ? parsed.casePackages[key]
          : [];
      const exactGoHit =
        !params.safeFilter ||
        parsed.cases.some((c) => matchesGoTestFilter(c.name, params.safeFilter!)) ||
        (parsed.total > 0 &&
          ownCasePkgs(params.safeFilter).length > 0 &&
          parsed.cases.some((c) => matchesGoTestParentFilter(c.name, params.safeFilter!)));
      const matchedGoPkgs = new Set(
        params.safeFilter
          ? [
              ...ownCasePkgs(params.safeFilter),
              ...(rootGoTestName ? ownCasePkgs(rootGoTestName) : []),
            ]
          : []
      );
      const ambiguousGoBareFilter = Boolean(
        params.safeFilter && parsedGoFilter && !parsedGoFilter.packageName && matchedGoPkgs.size > 1
      );
      const effectiveGoLoadErrors =
        params.safeFilter && parsed.total > 0 && exactGoHit
          ? parsed.loadErrorItems
              .filter(
                (e) =>
                  !e.isBuildFail ||
                  !e.pkg ||
                  matchedGoPkgs.size === 0 ||
                  matchedGoPkgs.has(e.pkg)
              )
              .map((e) => e.message)
          : parsed.loadErrors;
      const hasGoLoadErrors = effectiveGoLoadErrors.length > 0;
      const unrelatedPkgBuildFailure =
        Boolean(params.safeFilter) &&
        exactGoHit &&
        !hasGoLoadErrors &&
        !ambiguousGoBareFilter &&
        !logsTruncated &&
        parsed.loadErrorItems.some((e) => e.isBuildFail);
      const status =
        logsTruncated ||
        parsed.total === 0 ||
        !exactGoHit ||
        hasGoLoadErrors ||
        ambiguousGoBareFilter
          ? "ERROR"
          : parsed.passed === parsed.total &&
              (terminatedExitCode === 0 || unrelatedPkgBuildFailure)
            ? "PASSED"
            : "FAILED";
      const truncatedGoNote = logsTruncated
        ? "Go structured test output exceeded the 2 MiB capture limit and was truncated; complete test outcomes cannot be verified."
        : "";
      const zeroMatchNote =
        !logsTruncated && (parsed.total === 0 || !exactGoHit) && params.safeFilter
          ? `No test matched exact filter "${params.safeFilter}".`
          : "";
      const ambiguityGoNote = ambiguousGoBareFilter
        ? `Ambiguous exact filter "${params.safeFilter}" matched ${matchedGoPkgs.size} packages (${[...matchedGoPkgs].sort().join(", ")}); use a package-qualified filter (<pkg>::<TestName>).`
        : "";
      const goLoadErrText = hasGoLoadErrors ? effectiveGoLoadErrors.join("\n") : "";
      return {
        status,
        sandboxMode: "K8S_POD",
        passedCount: parsed.passed,
        totalCount: parsed.total,
        exitCode: terminatedExitCode,
        durationMs,
        stdout: preserveHeadAndTailOutput(parsed.cleanedStdout, MAX_OUTPUT_BYTES),
        stderr: [truncatedGoNote, zeroMatchNote, ambiguityGoNote, goLoadErrText]
          .filter(Boolean)
          .join("\n"),
        testCases: parsed.cases,
      };
    }

    const parsed = parseMarkerOutput(rawLogs, params.resultMarker);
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

    const hasLoadErrors = (parsed.loadErrors?.length ?? 0) > 0;
    const filterMismatch = Boolean(
      params.safeFilter &&
        parsed.total > 0 &&
        (parsed.cases.length === 0 ||
          parsed.cases.some(
            (c) =>
              !matchesStructuredTestFilter(
                params.language as "python" | "typescript",
                c.name,
                params.safeFilter!
              )
          ))
    );
    const status =
      parsed.total === 0 || hasLoadErrors || filterMismatch
        ? "ERROR"
        : parsed.passed === parsed.total && terminatedExitCode === 0
          ? "PASSED"
          : "FAILED";
    const zeroMatchNote =
      parsed.total === 0 && params.safeFilter
        ? `No test matched exact filter "${params.safeFilter}".`
        : "";
    const mismatchNote = filterMismatch
      ? `Filtered test run returned case identifier(s) that did not match exact filter "${params.safeFilter}".`
      : "";
    const loadErrText = hasLoadErrors ? parsed.loadErrors!.join("\n") : "";
    const truncatedCasesNote =
      (parsed.truncatedCases ?? 0) > 0
        ? `Case list truncated: ${parsed.truncatedCases} additional test case(s) omitted to stay within the 768 KiB structured result budget (failing cases prioritized).`
        : "";

    return {
      status,
      sandboxMode: "K8S_POD",
      passedCount: parsed.passed,
      totalCount: parsed.total,
      exitCode: terminatedExitCode,
      durationMs,
      stdout: preserveHeadAndTailOutput(parsed.cleanedStdout, MAX_OUTPUT_BYTES),
      stderr: [zeroMatchNote, mismatchNote, loadErrText, truncatedCasesNote]
        .filter(Boolean)
        .join("\n"),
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
