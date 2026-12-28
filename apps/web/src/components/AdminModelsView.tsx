"use client";

import { useCallback, useEffect, useState } from "react";
import { Cpu, KeyRound, Plus, Power } from "lucide-react";

interface ModelItem {
  id: string;
  name: string;
  provider: string;
  modelId: string;
  roleScope: string;
  baseUrl: string | null;
  apiKeyEnvVar: string | null;
  hasApiKey: boolean;
  maskedKeyHint: string | null;
  temperature: number;
  maxOutputTokens: number;
  inputCostPer1k: number;
  outputCostPer1k: number;
  enabled: boolean;
}

export function AdminModelsView() {
  const [models, setModels] = useState<ModelItem[]>([]);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState("MOCK");
  const [modelId, setModelId] = useState("mock-coder-custom");
  const [roleScope, setRoleScope] = useState("BOTH");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyEnvVar, setApiKeyEnvVar] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [temperature, setTemperature] = useState(0.2);
  const [maxOutputTokens, setMaxOutputTokens] = useState(2048);
  const [inputCostPer1k, setInputCostPer1k] = useState(0.001);
  const [outputCostPer1k, setOutputCostPer1k] = useState(0.002);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/models");
    if (res.ok) {
      const d = await res.json();
      setModels(d.models || []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const res = await fetch("/api/admin/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          provider,
          modelId,
          roleScope,
          baseUrl: baseUrl || undefined,
          apiKeyEnvVar: apiKeyEnvVar || undefined,
          apiKey: apiKey || undefined,
          temperature,
          maxOutputTokens,
          inputCostPer1k,
          outputCostPer1k,
          enabled: true,
        }),
      });
      const d = await res.json();
      if (!res.ok) {
        setError(d.error || "Failed to add model profile");
        return;
      }
      setName("");
      setApiKey("");
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function toggleEnabled(m: ModelItem) {
    await fetch(`/api/admin/models/${m.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !m.enabled }),
    });
    await load();
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900 flex items-center gap-2">
          <Cpu className="h-6 w-6 text-indigo-600" />
          Configurable AI Model Profiles
        </h1>
        <p className="text-sm text-slate-500 mt-0.5">
          Configure Coding Assistant and Evaluator LLM providers (OpenAI, Anthropic, Google Gemini, OpenAI-Compatible, or Built-in Mock). API keys are encrypted at rest with AES-256-GCM and never returned raw.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Create Model Form */}
        <form
          onSubmit={handleCreate}
          className="lg:col-span-5 bg-white rounded-xl border border-slate-200 p-5 space-y-3.5 text-xs"
        >
          <h2 className="font-semibold text-sm text-slate-900 flex items-center gap-1.5">
            <Plus className="h-4 w-4 text-indigo-600" /> Add Model Profile
          </h2>
          {error && (
            <div className="rounded-lg bg-rose-50 border border-rose-200 p-2.5 text-rose-700">
              {error}
            </div>
          )}

          <div>
            <label className="block font-medium text-slate-700 mb-1">Display Name</label>
            <input
              data-testid="model-name-input"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Claude Sonnet 4.6 Coding Profile"
              className="w-full rounded-lg border border-slate-300 px-3 py-2"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Provider</label>
              <select
                data-testid="model-provider-select"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 bg-white"
              >
                <option value="MOCK">MOCK (Deterministic Local)</option>
                <option value="OPENAI">OPENAI</option>
                <option value="ANTHROPIC">ANTHROPIC</option>
                <option value="GOOGLE">GOOGLE (Gemini)</option>
                <option value="OPENAI_COMPATIBLE">OPENAI_COMPATIBLE</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Role Scope</label>
              <select
                value={roleScope}
                onChange={(e) => setRoleScope(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 bg-white"
              >
                <option value="BOTH">Coding &amp; Evaluator</option>
                <option value="CODING">Coding Only</option>
                <option value="EVALUATOR">Evaluator Only</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block font-medium text-slate-700 mb-1">Model ID</label>
            <input
              data-testid="model-id-input"
              required
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              placeholder="gpt-6-luna / claude-sonnet-4-6 / gemini-3.5-flash-lite"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">API Key Env Var (optional)</label>
              <input
                value={apiKeyEnvVar}
                onChange={(e) => setApiKeyEnvVar(e.target.value)}
                placeholder="OPENAI_API_KEY"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Or Direct API Key (encrypted)</label>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="sk-..."
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono"
              />
            </div>
          </div>

          {provider === "OPENAI_COMPATIBLE" && (
            <div>
              <label className="block font-medium text-slate-700 mb-1">Base URL</label>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://openrouter.ai/api/v1"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono"
              />
            </div>
          )}

          <div className="grid grid-cols-4 gap-2">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Temp</label>
              <input
                type="number"
                step="0.1"
                min={0}
                max={2}
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Max Tok</label>
              <input
                type="number"
                value={maxOutputTokens}
                onChange={(e) => setMaxOutputTokens(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">In $/1k</label>
              <input
                type="number"
                step="0.0001"
                value={inputCostPer1k}
                onChange={(e) => setInputCostPer1k(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Out $/1k</label>
              <input
                type="number"
                step="0.0001"
                value={outputCostPer1k}
                onChange={(e) => setOutputCostPer1k(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </div>
          </div>

          <button
            type="submit"
            data-testid="create-model-submit"
            disabled={saving}
            className="w-full rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white py-2.5 font-medium cursor-pointer"
          >
            {saving ? "Saving..." : "Save Model Profile"}
          </button>
        </form>

        {/* Models List */}
        <div className="lg:col-span-7 space-y-3" data-testid="models-list">
          {models.map((m) => (
            <div
              key={m.id}
              className="bg-white rounded-xl border border-slate-200 p-4 flex flex-wrap items-center justify-between gap-3 text-xs"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-slate-900">{m.name}</span>
                  <span className="px-2 py-0.5 rounded bg-slate-100 font-mono text-[10px] text-slate-700">
                    {m.provider}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-indigo-50 text-[10px] text-indigo-700 font-medium">
                    {m.roleScope}
                  </span>
                </div>
                <div className="font-mono text-slate-500">
                  {m.modelId} • temp={m.temperature} • maxOut={m.maxOutputTokens}
                </div>
                <div className="flex items-center gap-2 text-[11px] text-slate-500">
                  <KeyRound className="h-3 w-3" />
                  {m.maskedKeyHint
                    ? `Encrypted key (${m.maskedKeyHint})`
                    : m.apiKeyEnvVar
                      ? `Env var: ${m.apiKeyEnvVar}`
                      : m.provider === "MOCK"
                        ? "Built-in deterministic mock (no key needed)"
                        : "Default provider env var"}
                </div>
              </div>

              <button
                type="button"
                onClick={() => void toggleEnabled(m)}
                className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium border cursor-pointer ${
                  m.enabled
                    ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                    : "bg-slate-100 border-slate-200 text-slate-500"
                }`}
              >
                <Power className="h-3.5 w-3.5" />
                {m.enabled ? "Enabled" : "Disabled"}
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
