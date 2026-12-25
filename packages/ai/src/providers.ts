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

export function resolveApiKey(config: RuntimeModelConfig): string | undefined {
  if (config.encryptedApiKey) {
    return decryptSecret(config.encryptedApiKey);
  }
  if (config.apiKeyEnvVar) {
    return process.env[config.apiKeyEnvVar];
  }
  switch (config.provider) {
    case "OPENAI":
      return process.env.OPENAI_API_KEY;
    case "ANTHROPIC":
      return process.env.ANTHROPIC_API_KEY;
    case "GOOGLE":
      return process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    case "OPENAI_COMPATIBLE":
      return process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY;
    case "MOCK":
      return "mock-key";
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

export function estimateCostUsd(
  config: Pick<RuntimeModelConfig, "inputCostPer1k" | "outputCostPer1k">,
  inputTokens: number,
  outputTokens: number
): number {
  const cost =
    (inputTokens / 1000) * config.inputCostPer1k +
    (outputTokens / 1000) * config.outputCostPer1k;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function estimateTokensRough(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}
