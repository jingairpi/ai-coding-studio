import { execFile, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { sanitizeTestNameFilter, sanitizeWorkspacePath, type Language } from "@ais/shared";
import {
  executeInK8sPod,
  isK8sSandboxConfigured,
  preserveHeadAndTailOutput,
  resolveSandboxImage,
} from "./k8s-executor.ts";
import {
  buildGoExactTestRegex,
  buildNodeRunnerScript,
  buildPythonRunnerScript,
  createBoundedOutputCapture,
  encodeFilterJson,
  matchesGoTestFilter,
  matchesGoTestParentFilter,
  matchesStructuredTestFilter,
  parseGoTestFilter,
  resolveAllowedGoPackages,
} from "./runners.ts";
import { finalizeSandboxResult } from "./result-finalizer.ts";

export {
  buildGoExactTestRegex,
  matchesGoTestFilter,
  matchesGoTestParentFilter,
  matchesStructuredTestFilter,
  parseGoTestFilter,
  resolveAllowedGoPackages,
};
import type {
  ResolvedSandboxMode,
  SandboxExecutionRequest,
  SandboxExecutionResult,
  SandboxModeOption,
} from "./types.ts";

const MAX_OUTPUT_BYTES = 65_536;
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_GO_TIMEOUT_MS = 30_000;

const DOCKER_INFRA_STDERR_RE =
  /(?:^|\n)\s*(?:docker:|Unable to find image|Cannot connect to the Docker daemon|Error response from daemon|OCI runtime|permission denied|exec format error|executable file not found|no such file or directory|unknown flag|invalid reference|spawn\s+docker\b|sh:\s.*not found)/i;

export interface DockerContainerInspectState {
  startedAt: string;
  stateError: string;
  exitCode: number;
}

/**
 * Classifies Docker exit codes 125–127 as platform infrastructure errors (UNAVAILABLE)
 * using daemon-authoritative container state (`docker inspect`) whenever available so
 * candidate code can never spoof an outage via exit codes or stderr, and daemon/OCI
 * start failures are never graded as candidate failures:
 * - When `inspectState` is provided:
 *   - `null` (inspect failed / container never created / daemon unreachable) -> UNAVAILABLE.
 *   - non-empty `stateError` or zero `startedAt` (`0001-01-01...`) -> UNAVAILABLE (never started).
 *   - non-zero `startedAt` and empty `stateError` -> container executed candidate code (ERROR).
 * - When `inspectState` is omitted (fallback helper): matches when stderr is omitted or
 *   carries a Docker/runtime stderr signature.
 */
export function classifyDockerExitFromInspect(
  exitCode: number,
  inspectState: DockerContainerInspectState | null
): boolean {
  if (exitCode !== 125 && exitCode !== 126 && exitCode !== 127) return false;
  if (inspectState === null) return true;
  if (inspectState.stateError.trim().length > 0) return true;
  if (!inspectState.startedAt || inspectState.startedAt.startsWith("0001-01-01")) return true;
  return false;
}

export function isDockerInfraFailure(
  exitCode: number,
  stderr?: string,
  options?: { inspectState?: DockerContainerInspectState | null }
): boolean {
  if (exitCode !== 125 && exitCode !== 126 && exitCode !== 127) return false;
  if (options && "inspectState" in options) {
    return classifyDockerExitFromInspect(exitCode, options.inspectState ?? null);
  }
  if (stderr === undefined) return true;
  return DOCKER_INFRA_STDERR_RE.test(stderr);
}

async function inspectDockerContainerStateAsync(
  containerName: string
): Promise<DockerContainerInspectState | null> {
  try {
    const { stdout } = await execFileAsync(
      "docker",
      [
        "inspect",
        "--format",
        "{{.State.StartedAt}}\t{{.State.Error}}\t{{.State.ExitCode}}",
        containerName,
      ],
      { encoding: "utf8", timeout: 5000 }
    );
    if (!stdout) return null;
    const line = stdout.trim().split(/\r?\n/)[0] ?? "";
    const parts = line.split("\t");
    if (parts.length < 3) return null;
    return {
      startedAt: parts[0].trim(),
      stateError: parts[1].trim(),
      exitCode: Number(parts[2].trim()) || 0,
    };
  } catch {
    return null;
  }
}

export async function removeDockerContainerAsync(
  containerName: string,
  runner: (cmd: string, args: string[], opts: { timeout: number }) => Promise<unknown> = (
    cmd,
    args,
    opts
  ) => execFileAsync(cmd, args, opts)
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await runner("docker", ["rm", "-f", containerName], { timeout: 5000 });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/No such container/i.test(msg)) return true;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 200));
      } else {
        console.warn(`[sandbox] Failed to remove Docker container "${containerName}": ${msg}`);
      }
    }
  }
  return false;
}

export function resolveDefaultSandboxTimeoutMs(language: Language): number {
  return Number(process.env.SANDBOX_TIMEOUT_MS) || (language === "go" ? DEFAULT_GO_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
}

function commandExists(cmd: string): boolean {
  const res = spawnSync("which", [cmd], { stdio: "ignore" });
  return res.status === 0;
}

const DOCKER_IMAGE_CACHE_TTL_MS = 30_000;
const dockerImageAvailableCache = new Map<string, number>();

export function invalidateDockerImageCache(image?: string): void {
  if (image === undefined) {
    dockerImageAvailableCache.clear();
  } else {
    dockerImageAvailableCache.delete(image);
  }
}

export function isDockerImageCached(image: string): boolean {
  const cachedUntil = dockerImageAvailableCache.get(image);
  return cachedUntil !== undefined && Date.now() < cachedUntil;
}

export function markDockerImageCachedForTest(image: string, ttlMs = DOCKER_IMAGE_CACHE_TTL_MS): void {
  dockerImageAvailableCache.set(image, Date.now() + ttlMs);
}

async function isDockerAvailableForImageAsync(image: string): Promise<boolean> {
  const cachedUntil = dockerImageAvailableCache.get(image);
  if (cachedUntil !== undefined && Date.now() < cachedUntil) {
    return true;
  }
  // `docker image inspect` verifies both Docker daemon reachability and local image presence asynchronously.
  try {
    await execFileAsync("docker", ["image", "inspect", image], { timeout: 5000 });
    dockerImageAvailableCache.set(image, Date.now() + DOCKER_IMAGE_CACHE_TTL_MS);
    return true;
  } catch {
    dockerImageAvailableCache.delete(image);
    return false;
  }
}

function getNodeMajorVersion(): number {
  const match = /^v?(\d+)/.exec(process.version);
  return match ? Number(match[1]) : 22;
}

function buildSanitizedEnv(workDir: string, testNameFilter?: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin",
    HOME: workDir,
    TMPDIR: path.join(workDir, ".tmp"),
    GOCACHE: path.join(workDir, ".gocache"),
    GOPATH: path.join(workDir, ".gopath"),
    PYTHONDONTWRITEBYTECODE: "1",
    NODE_NO_WARNINGS: "1",
    ...(testNameFilter ? { AIS_TEST_FILTER_JSON: encodeFilterJson(testNameFilter) } : {}),
  };
}

function runSubprocess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutMs: number;
    markerPrefix?: string;
    onTimeout?: () => void;
  }
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  stdoutTruncated: boolean;
}> {
  return new Promise((resolve) => {
    const CAP_BYTES = 2 * 1024 * 1024;
    const stdoutCapture = createBoundedOutputCapture(
      CAP_BYTES,
      64 * 1024,
      1024 * 1024,
      options.markerPrefix
    );
    const stderrCapture = createBoundedOutputCapture(CAP_BYTES, 64 * 1024, 256 * 1024);
    let timedOut = false;

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killTree = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited
          }
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      options.onTimeout?.();
      killTree();
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutCapture.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrCapture.push(chunk);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      const stderr = stderrCapture.toString();
      resolve({
        exitCode: 127,
        stdout: stdoutCapture.toString(),
        stderr: stderr ? `${stderr}\n${err.message}` : err.message,
        timedOut: false,
        stdoutTruncated: stdoutCapture.isTruncated(),
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout: stdoutCapture.toString(),
        stderr: stderrCapture.toString(),
        timedOut,
        stdoutTruncated: stdoutCapture.isTruncated(),
      });
    });
  });
}

async function writeSafeFile(rootDir: string, relativePath: string, content: string): Promise<void> {
  const fullPath = path.resolve(rootDir, relativePath);
  const resolvedRoot = path.resolve(rootDir);
  if (!fullPath.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Resolved path escapes sandbox directory: ${relativePath}`);
  }
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, "utf8");
}

function isStrictIsolationRequired(requested?: SandboxModeOption): boolean {
  if (
    process.env.SANDBOX_REQUIRE_DOCKER === "true" ||
    process.env.SANDBOX_REQUIRE_ISOLATION === "true"
  ) {
    return true;
  }
  if (requested === "docker" || requested === "k8s") return true;
  if (
    process.env.NODE_ENV === "production" &&
    !(
      requested === "local-fallback" &&
      process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK === "true"
    )
  ) {
    return true;
  }
  return false;
}

async function resolveMode(
  language: Language,
  requested?: SandboxModeOption
): Promise<{ mode: ResolvedSandboxMode; unavailableReason?: string }> {
  const option: SandboxModeOption =
    requested ?? ((process.env.SANDBOX_MODE as SandboxModeOption | undefined) || "auto");
  const strictRequired = isStrictIsolationRequired(option);
  if (option === "local-fallback") {
    if (strictRequired) {
      return {
        mode: isK8sSandboxConfigured() ? "K8S_POD" : "DOCKER",
        unavailableReason:
          "Isolated sandbox (Kubernetes Pod or Docker) is strictly required in production or when SANDBOX_REQUIRE_DOCKER/SANDBOX_REQUIRE_ISOLATION=true; local fallback is disabled.",
      };
    }
    return { mode: "LOCAL_FALLBACK" };
  }
  if (option === "k8s") {
    if (isK8sSandboxConfigured()) return { mode: "K8S_POD" };
    return {
      mode: "K8S_POD",
      unavailableReason:
        "Kubernetes sandbox mode requested but cluster credentials (KUBERNETES_SERVICE_HOST / K8S_API_URL) are unavailable.",
    };
  }
  if (option === "auto" && isK8sSandboxConfigured()) {
    return { mode: "K8S_POD" };
  }
  const image = resolveSandboxImage(language);
  const dockerReady = await isDockerAvailableForImageAsync(image);
  if (dockerReady) return { mode: "DOCKER" };
  if (strictRequired) {
    return {
      mode: "DOCKER",
      unavailableReason: `Isolated Docker sandbox image (${image}) is unavailable and fail-closed isolation is enforced.`,
    };
  }
  return { mode: "LOCAL_FALLBACK" };
}

export function detectLocalRuntimeCapabilities(): Record<Language, { available: boolean; detail: string }> {
  return {
    python: {
      available: commandExists("python3"),
      detail: commandExists("python3") ? "python3 available" : "python3 not found",
    },
    typescript: {
      available: commandExists("node"),
      detail: commandExists("node") ? `node ${process.version} available` : "node not found",
    },
    go: {
      available: commandExists("go"),
      detail: commandExists("go")
        ? "go available"
        : "go binary not installed locally (enable Docker with golang:1.23-alpine or install Go)",
    },
  };
}

export async function executeInSandbox(
  request: SandboxExecutionRequest
): Promise<SandboxExecutionResult> {
  const startedAt = Date.now();
  const timeoutMs = request.timeoutMs ?? resolveDefaultSandboxTimeoutMs(request.language);
  const safeFilter = sanitizeTestNameFilter(request.testNameFilter);
  const resolved = await resolveMode(request.language, request.mode);
  const sandboxMode = resolved.mode;

  if (resolved.unavailableReason) {
    return {
      status: "UNAVAILABLE",
      sandboxMode,
      passedCount: 0,
      totalCount: 0,
      exitCode: 127,
      durationMs: Date.now() - startedAt,
      stdout: "",
      stderr: resolved.unavailableReason,
      testCases: [],
    };
  }

  const runNonce = crypto.randomBytes(8).toString("hex");
  const resultMarker = `__AIS_RESULT_${runNonce}__:`;
  const authoritativeTestPaths = request.testFiles.map((tf) => sanitizeWorkspacePath(tf.path));

  // For package-qualified Go single-test filters, validate that the package belongs to the
  // workspace's go.mod module and contains official test files, resolving to a workspace-relative
  // directory (`"."` or `"./<subdir>"`). Blocks Go stdlib / external package execution (e.g. `errors::TestIs`).
  let resolvedGoFilter: { pkgTarget: string; regex: string } | undefined;
  if (request.language === "go" && safeFilter) {
    const parsedGoFilter = parseGoTestFilter(safeFilter);
    if (parsedGoFilter.packageName) {
      const allowedPkgs = resolveAllowedGoPackages(request.workspaceFiles, request.testFiles);
      const relTarget = allowedPkgs.get(parsedGoFilter.packageName);
      if (!relTarget) {
        return {
          status: "ERROR",
          sandboxMode,
          passedCount: 0,
          totalCount: 0,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          stdout: "",
          stderr: `No test matched exact filter "${safeFilter}".`,
          testCases: [],
        };
      }
      resolvedGoFilter = { pkgTarget: relTarget, regex: parsedGoFilter.regex };
    } else {
      resolvedGoFilter = { pkgTarget: "./...", regex: parsedGoFilter.regex };
    }
  }

  const isCandidateTestShadow = (safePath: string): boolean => {
    if (request.language === "go" && safePath.endsWith("_test.go") && authoritativeTestPaths.length > 0) {
      return true;
    }
    return false;
  };

  if (sandboxMode === "K8S_POD") {
    // Validate & layer files in strict order: workspace (excluding Go test shadows) -> immutable tests -> immutable runner
    const layered = new Map<string, string>();
    for (const file of request.workspaceFiles) {
      const sp = sanitizeWorkspacePath(file.path);
      if (isCandidateTestShadow(sp)) continue;
      layered.set(sp, file.content);
    }
    for (const testFile of request.testFiles) {
      layered.set(sanitizeWorkspacePath(testFile.path), testFile.content);
    }
    if (request.language === "python") {
      layered.set("_ais_runner.py", buildPythonRunnerScript(resultMarker, authoritativeTestPaths));
    } else if (request.language === "typescript") {
      layered.set("_ais_runner.mjs", buildNodeRunnerScript(resultMarker, authoritativeTestPaths));
    }
    return executeInK8sPod({
      language: request.language,
      files: Array.from(layered.entries()).map(([p, content]) => ({ path: p, content })),
      resultMarker,
      safeFilter,
      goRegex: resolvedGoFilter?.regex,
      goPkgTarget: resolvedGoFilter?.pkgTarget,
      timeoutMs,
    });
  }

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ais-sandbox-"));
  let dockerContainerToClean: string | null = null;

  try {
    await fs.mkdir(path.join(workDir, ".tmp"), { recursive: true });
    // Write candidate workspace files FIRST, validating every path and skipping Go *_test.go shadows.
    for (const file of request.workspaceFiles) {
      const safePath = sanitizeWorkspacePath(file.path);
      if (isCandidateTestShadow(safePath)) continue;
      await writeSafeFile(workDir, safePath, file.content);
    }

    // Overwrite with immutable test files AFTER candidate files so candidate cannot clobber tests.
    for (const testFile of request.testFiles) {
      const safePath = sanitizeWorkspacePath(testFile.path);
      await writeSafeFile(workDir, safePath, testFile.content);
    }

    // Write immutable runner script last with per-run nonce marker and authoritative test list.
    if (request.language === "python") {
      await writeSafeFile(
        workDir,
        "_ais_runner.py",
        buildPythonRunnerScript(resultMarker, authoritativeTestPaths)
      );
    } else if (request.language === "typescript") {
      await writeSafeFile(
        workDir,
        "_ais_runner.mjs",
        buildNodeRunnerScript(resultMarker, authoritativeTestPaths)
      );
    }

    let command: string;
    let args: string[];
    const dockerContainerName =
      sandboxMode === "DOCKER" ? `ais-run-${crypto.randomBytes(6).toString("hex")}` : null;

    if (sandboxMode === "DOCKER") {
      const image = resolveSandboxImage(request.language);
      const goTestArgs = resolvedGoFilter
        ? ["-run", resolvedGoFilter.regex, resolvedGoFilter.pkgTarget]
        : ["./..."];
      const innerCmd =
        request.language === "python"
          ? ["python3", "-I", "_ais_runner.py"]
          : request.language === "typescript"
            ? ["node", "--experimental-strip-types", "_ais_runner.mjs"]
            : [
                "sh",
                "-c",
                'mkdir -p /work/.gocache && ([ ! -d /opt/gocache ] || cp -r /opt/gocache/. /work/.gocache/) && exec go test -vet=off -json "$@"',
                "sh",
                ...goTestArgs,
              ];

      const uidGidFlags =
        typeof process.getuid === "function" && typeof process.getgid === "function"
          ? ["--user", `${process.getuid()}:${process.getgid()}`]
          : [];
      const isGo = request.language === "go";
      const dockerMem = isGo ? "512m" : "256m";
      const dockerCpus = isGo ? "2" : "0.5";
      const dockerPids = isGo ? "128" : "64";

      dockerContainerToClean = dockerContainerName;
      command = "docker";
      args = [
        "run",
        "--label",
        "ais.managed=true",
        "--name",
        dockerContainerName!,
        ...uidGidFlags,
        "--network=none",
        `--memory=${dockerMem}`,
        `--memory-swap=${dockerMem}`,
        `--cpus=${dockerCpus}`,
        `--pids-limit=${dockerPids}`,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "-e",
        "HOME=/work",
        "-e",
        "TMPDIR=/work/.tmp",
        "-e",
        "GOCACHE=/work/.gocache",
        "-e",
        "GOPATH=/work/.gopath",
        ...(isGo ? ["-e", "GOMAXPROCS=2"] : []),
        ...(safeFilter && request.language !== "go"
          ? ["-e", `AIS_TEST_FILTER_JSON=${encodeFilterJson(safeFilter)}`]
          : []),
        "-v",
        `${workDir}:/work:rw`,
        "-w",
        "/work",
        image,
        ...innerCmd,
      ];
    } else {
      // LOCAL_FALLBACK mode
      if (request.language === "python") {
        if (!commandExists("python3")) {
          return {
            status: "UNAVAILABLE",
            sandboxMode,
            passedCount: 0,
            totalCount: 0,
            exitCode: 127,
            durationMs: Date.now() - startedAt,
            stdout: "",
            stderr: "Python runtime (python3) is not installed on this host and Docker sandbox is unavailable.",
            testCases: [],
          };
        }
        command = "python3";
        args = ["-I", "_ais_runner.py"];
      } else if (request.language === "typescript") {
        if (!commandExists("node")) {
          return {
            status: "UNAVAILABLE",
            sandboxMode,
            passedCount: 0,
            totalCount: 0,
            exitCode: 127,
            durationMs: Date.now() - startedAt,
            stdout: "",
            stderr: "Node.js runtime is not installed on this host and Docker sandbox is unavailable.",
            testCases: [],
          };
        }
        command = "node";
        // Node 22 needs --experimental-strip-types; Node 24+ strips types natively.
        const major = getNodeMajorVersion();
        args = major === 22 ? ["--experimental-strip-types", "_ais_runner.mjs"] : ["_ais_runner.mjs"];
      } else {
        if (!commandExists("go")) {
          return {
            status: "UNAVAILABLE",
            sandboxMode,
            passedCount: 0,
            totalCount: 0,
            exitCode: 127,
            durationMs: Date.now() - startedAt,
            stdout: "",
            stderr:
              "Go runtime is not installed locally and Docker sandbox (golang:1.23-alpine) is unavailable. Install Go (`brew install go`) or start Docker to run Go tests.",
            testCases: [],
          };
        }
        command = "go";
        args = resolvedGoFilter
          ? ["test", "-vet=off", "-json", "-run", resolvedGoFilter.regex, resolvedGoFilter.pkgTarget]
          : ["test", "-vet=off", "-json", "./..."];
      }
    }

    const env = sandboxMode === "DOCKER" ? process.env : buildSanitizedEnv(workDir, safeFilter);
    const runResult = await runSubprocess(command, args, {
      cwd: workDir,
      env,
      timeoutMs,
      markerPrefix: request.language === "go" ? undefined : resultMarker,
      onTimeout: dockerContainerName
        ? () => {
            try {
              const killer = spawn("docker", ["rm", "-f", dockerContainerName], {
                stdio: "ignore",
                detached: true,
              });
              killer.unref();
            } catch {
              // ignore cleanup errors
            }
          }
        : undefined,
    });

    const durationMs = Date.now() - startedAt;

    const displayStdout = preserveHeadAndTailOutput(runResult.stdout, MAX_OUTPUT_BYTES).trim();
    const displayStderr = preserveHeadAndTailOutput(runResult.stderr, MAX_OUTPUT_BYTES).trim();

    if (runResult.timedOut) {
      return {
        status: "TIMEOUT",
        sandboxMode,
        passedCount: 0,
        totalCount: 0,
        exitCode: 124,
        durationMs,
        stdout: displayStdout,
        stderr: `Execution timed out after ${timeoutMs}ms.\n${displayStderr}`.trim(),
        testCases: [],
      };
    }

    if (sandboxMode === "DOCKER" && runResult.exitCode === 137) {
      return {
        status: "TIMEOUT",
        sandboxMode,
        passedCount: 0,
        totalCount: 0,
        exitCode: 137,
        durationMs,
        stdout: displayStdout,
        stderr: [
          "Execution terminated due to container memory/resource limit (exit code 137).",
          displayStderr,
        ]
          .filter(Boolean)
          .join("\n"),
        testCases: [],
      };
    }

    if (
      sandboxMode === "DOCKER" &&
      (runResult.exitCode === 125 || runResult.exitCode === 126 || runResult.exitCode === 127)
    ) {
      const inspectState = dockerContainerName
        ? await inspectDockerContainerStateAsync(dockerContainerName)
        : null;
      if (isDockerInfraFailure(runResult.exitCode, runResult.stderr, { inspectState })) {
        invalidateDockerImageCache(resolveSandboxImage(request.language));
        return {
          status: "UNAVAILABLE",
          sandboxMode,
          passedCount: 0,
          totalCount: 0,
          exitCode: runResult.exitCode,
          durationMs,
          stdout: displayStdout,
          stderr:
            displayStderr ||
            inspectState?.stateError ||
            `Docker container infrastructure failure (exit code ${runResult.exitCode}).`,
          testCases: [],
        };
      }
    }

    return finalizeSandboxResult({
      language: request.language,
      sandboxMode,
      rawStdout: runResult.stdout,
      displayStdout,
      displayStderr,
      exitCode: runResult.exitCode,
      durationMs,
      stdoutTruncated: runResult.stdoutTruncated,
      resultMarker,
      safeFilter,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      formatOutput: preserveHeadAndTailOutput,
    });
  } finally {
    if (dockerContainerToClean) {
      await removeDockerContainerAsync(dockerContainerToClean);
    }
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
