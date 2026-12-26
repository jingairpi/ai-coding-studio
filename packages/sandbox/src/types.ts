import type { CodeFile, Language, TestCaseResult } from "@ais/shared";

export type SandboxModeOption = "auto" | "k8s" | "docker" | "local-fallback";
export type ResolvedSandboxMode = "K8S_POD" | "DOCKER" | "LOCAL_FALLBACK";
export type ExecutionStatus = "PASSED" | "FAILED" | "ERROR" | "TIMEOUT" | "UNAVAILABLE";

export interface SandboxExecutionRequest {
  language: Language;
  workspaceFiles: CodeFile[];
  testFiles: CodeFile[];
  testNameFilter?: string;
  mode?: SandboxModeOption;
  timeoutMs?: number;
}

export interface SandboxExecutionResult {
  status: ExecutionStatus;
  sandboxMode: ResolvedSandboxMode;
  passedCount: number;
  totalCount: number;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  testCases: TestCaseResult[];
}
