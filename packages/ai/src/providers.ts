import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV1 } from "ai";
import type { ModelProvider } from "@ais/shared";
import { decryptSecret } from "./crypto.ts";

export interface RuntimeModelConfig {
  id: string;
  name: string;
  provider: ModelProvider;
  modelId: string;
  baseUrl?: string | null;
  apiKeyEnvVar?: string | null;
  encryptedApiKey?: string | null;
  temperature: number;
  maxOutputTokens: number;
  inputCostPer1k: number;
  outputCostPer1k: number;
}

function isLoopbackUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

function isOpenRouterUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

export function resolveApiKey(config: RuntimeModelConfig): string | undefined {
  if (config.encryptedApiKey) {
    return decryptSecret(config.encryptedApiKey);
  }
  if (config.apiKeyEnvVar) {
    return process.env[config.apiKeyEnvVar];
  }
  // Never send default official provider keys to custom third-party baseUrls
  const hasCustomBaseUrl = Boolean(config.baseUrl?.trim());
  switch (config.provider) {
    case "OPENAI":
      return hasCustomBaseUrl ? undefined : process.env.OPENAI_API_KEY;
    case "ANTHROPIC":
      return hasCustomBaseUrl ? undefined : process.env.ANTHROPIC_API_KEY;
    case "GOOGLE":
      return hasCustomBaseUrl ? undefined : process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    case "OPENAI_COMPATIBLE":
      // Never forward OPENAI_API_KEY to arbitrary third-party compatible endpoints.
      // Allow OpenRouter key only for verified openrouter.ai hostnames, and dummy key only for loopback.
      if (process.env.OPENROUTER_API_KEY && isOpenRouterUrl(config.baseUrl)) {
        return process.env.OPENROUTER_API_KEY;
      }
      return isLoopbackUrl(config.baseUrl) ? "local-no-auth" : undefined;
    case "MOCK":
      return "mock-key";
  }
}

export function hasUsableModelKey(config: RuntimeModelConfig): boolean {
  if (config.provider === "MOCK") return true;
  try {
    const resolved = resolveApiKey(config);
    return typeof resolved === "string" && resolved.trim().length > 0;
  } catch {
    return false;
  }
}

export function createLanguageModel(config: RuntimeModelConfig): LanguageModelV1 {
  const apiKey = resolveApiKey(config);
  if (config.provider === "MOCK") {
    throw new Error("MOCK provider is handled directly by deterministic local adapters.");
  }
  if (!apiKey) {
    throw new Error(
      `Missing API key for model profile "${config.name}" (${config.provider}). Configure an API key or env var.`
    );
  }

  switch (config.provider) {
    case "OPENAI": {
      const openai = createOpenAI({
        apiKey,
        baseURL: config.baseUrl || undefined,
      });
      return openai(config.modelId);
    }
    case "ANTHROPIC": {
      const anthropic = createAnthropic({
        apiKey,
        baseURL: config.baseUrl || undefined,
      });
      return anthropic(config.modelId);
    }
    case "GOOGLE": {
      const google = createGoogleGenerativeAI({
        apiKey,
        baseURL: config.baseUrl || undefined,
      });
      return google(config.modelId);
    }
    case "OPENAI_COMPATIBLE": {
      if (!config.baseUrl) {
        throw new Error(`OPENAI_COMPATIBLE model "${config.name}" requires baseUrl.`);
      }
      const compat = createOpenAICompatible({
        name: config.name,
        apiKey,
        baseURL: config.baseUrl,
      });
      return compat(config.modelId);
    }
  }
}

export function safeTokenCount(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw);
  }
  return Math.max(0, Math.round(fallback));
}

export function estimateCostUsd(
  config: Pick<RuntimeModelConfig, "inputCostPer1k" | "outputCostPer1k">,
  inputTokens: number,
  outputTokens: number
): number {
  const safeIn = safeTokenCount(inputTokens, 0);
  const safeOut = safeTokenCount(outputTokens, 0);
  const cost =
    (safeIn / 1000) * config.inputCostPer1k +
    (safeOut / 1000) * config.outputCostPer1k;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function estimateTokensRough(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}
