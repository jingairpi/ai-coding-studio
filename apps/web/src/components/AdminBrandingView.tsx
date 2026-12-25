"use client";

import { useState } from "react";
import { Check, Palette, RotateCcw, Upload, X } from "lucide-react";
import type { BrandConfig } from "@ais/shared";
import { BrandMark, useBrand } from "./BrandProvider";

const PRESETS: Array<{ name: string; config: Partial<BrandConfig> }> = [
  {
    name: "Indigo Studio",
    config: {
      primaryColor: "#4f46e5",
      accentColor: "#059669",
      surfaceColor: "#f8fafc",
      ideSurfaceColor: "#0f172a",
    },
  },
  {
    name: "Neocloud Emerald",
    config: {
      primaryColor: "#059669",
      accentColor: "#0284c7",
      surfaceColor: "#f4fbf7",
      ideSurfaceColor: "#091512",
    },
  },
  {
    name: "Ocean Cobalt",
    config: {
      primaryColor: "#0369a1",
      accentColor: "#7c3aed",
      surfaceColor: "#f5f9fc",
      ideSurfaceColor: "#0b1324",
    },
  },
  {
    name: "Carbon Crimson",
    config: {
      primaryColor: "#be123c",
      accentColor: "#0d9488",
      surfaceColor: "#faf9fa",
      ideSurfaceColor: "#141115",
    },
  },
];

export function AdminBrandingView() {
  const { brand, setBrand } = useBrand();
  const [form, setForm] = useState<BrandConfig>(brand);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      const res = await fetch("/api/admin/branding", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Failed to update branding");
        return;
      }
      setBrand(data.brand);
      setForm(data.brand);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 3000);
    } finally {
      setSaving(false);
    }
  }

  function handleLogoFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      setError("Please upload a PNG, JPEG, or WebP logo image.");
      return;
    }
    if (file.size > 180_000) {
      setError("Logo image must be under 180 KB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setError(null);
        setForm((prev) => ({ ...prev, logoUrl: reader.result as string }));
      }
    };
    reader.readAsDataURL(file);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900 flex items-center gap-2">
          <Palette className="h-6 w-6" style={{ color: form.primaryColor }} />
          Branding, Colors &amp; Logo Configuration
        </h1>
        <p className="text-sm text-slate-500 mt-0.5">
          Customize your platform identity across Staff Console, Login, Candidate Lobby &amp; IDE Workspace, and exported hiring packets.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <form
          onSubmit={handleSave}
          className="lg:col-span-7 bg-white rounded-xl border border-slate-200 p-6 space-y-5 text-xs"
        >
          {error && (
            <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-rose-700">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Application Name</label>
              <input
                data-testid="brand-app-name-input"
                required
                value={form.appName}
                onChange={(e) => setForm((prev) => ({ ...prev, appName: e.target.value }))}
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Tagline / Subtitle</label>
              <input
                data-testid="brand-tagline-input"
                required
                value={form.tagline}
                onChange={(e) => setForm((prev) => ({ ...prev, tagline: e.target.value }))}
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
          </div>

          {/* Logo URL / Upload */}
          <div className="space-y-2 pt-2 border-t border-slate-100">
            <label className="block font-medium text-slate-700">
              Organization Logo (HTTPS URL or PNG/JPEG/WebP Upload)
            </label>
            <div className="flex gap-2">
              <input
                data-testid="brand-logo-url-input"
                value={form.logoUrl ?? ""}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, logoUrl: e.target.value || null }))
                }
                placeholder="https://company.com/logo.png or upload below"
                className="flex-1 rounded-lg border border-slate-300 px-3 py-2 font-mono"
              />
              {form.logoUrl && (
                <button
                  type="button"
                  onClick={() => setForm((prev) => ({ ...prev, logoUrl: null }))}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" /> Clear
                </button>
              )}
            </div>
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-slate-300 hover:border-slate-400 px-3 py-1.5 text-slate-600 cursor-pointer">
              <Upload className="h-3.5 w-3.5" />
              Upload PNG / WebP Logo (≤ 180 KB)
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={handleLogoFileUpload}
                className="hidden"
              />
            </label>
          </div>

          {/* Curated Theme Presets */}
          <div className="space-y-2 pt-2 border-t border-slate-100">
            <div className="font-medium text-slate-700">Curated Theme Presets</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {PRESETS.map((preset) => (
                <button
                  key={preset.name}
                  type="button"
                  data-testid={`brand-preset-${preset.name.toLowerCase().replace(/\s+/g, "-")}`}
                  onClick={() => setForm((prev) => ({ ...prev, ...preset.config }))}
                  className="rounded-lg border border-slate-200 hover:border-slate-400 p-2.5 text-left transition cursor-pointer"
                >
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <span
                      className="h-3.5 w-3.5 rounded-full"
                      style={{ backgroundColor: preset.config.primaryColor }}
                    />
                    <span
                      className="h-3.5 w-3.5 rounded-full"
                      style={{ backgroundColor: preset.config.accentColor }}
                    />
                    <span
                      className="h-3.5 w-3.5 rounded-full border border-slate-300"
                      style={{ backgroundColor: preset.config.ideSurfaceColor }}
                    />
                  </div>
                  <div className="font-medium text-slate-800">{preset.name}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Custom Hex Pickers */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100">
            {(
              [
                ["primaryColor", "Primary Color"],
                ["accentColor", "Accent Color"],
                ["surfaceColor", "Console Surface"],
                ["ideSurfaceColor", "IDE Surface"],
              ] as const
            ).map(([key, label]) => (
              <div key={key}>
                <label className="block font-medium text-slate-700 mb-1">{label}</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="color"
                    value={form[key]}
                    onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))}
                    className="h-8 w-8 rounded border border-slate-300 cursor-pointer"
                  />
                  <input
                    data-testid={`brand-${key}-input`}
                    value={form[key]}
                    onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))}
                    className="w-full rounded border border-slate-300 px-2 py-1 font-mono text-[11px]"
                  />
                </div>
              </div>
            ))}
          </div>

          <div className="pt-3 flex items-center justify-between">
            <button
              type="button"
              onClick={() =>
                setForm({
                  appName: "AI Interview Studio",
                  tagline: "Technical Assessment Platform",
                  logoUrl: null,
                  primaryColor: "#4f46e5",
                  accentColor: "#059669",
                  surfaceColor: "#f8fafc",
                  ideSurfaceColor: "#0f172a",
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-slate-600 hover:bg-slate-50 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Reset Defaults
            </button>

            <div className="flex items-center gap-3">
              {savedNotice && (
                <span
                  data-testid="brand-saved-notice"
                  className="inline-flex items-center gap-1 text-emerald-700 font-medium"
                >
                  <Check className="h-3.5 w-3.5" /> Branding saved &amp; applied live
                </span>
              )}
              <button
                type="submit"
                data-testid="brand-save-btn"
                disabled={saving}
                style={{ backgroundColor: form.primaryColor }}
                className="rounded-lg text-white px-5 py-2 font-medium hover:opacity-95 disabled:opacity-50 cursor-pointer"
              >
                {saving ? "Saving..." : "Save Branding"}
              </button>
            </div>
          </div>
        </form>

        {/* Live Preview Card */}
        <div className="lg:col-span-5 space-y-4">
          <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
            <div className="text-xs font-semibold text-slate-700 uppercase tracking-wider">
              Live Preview
            </div>

            {/* Staff Header Preview */}
            <div
              className="rounded-xl border border-slate-200 overflow-hidden"
              style={{ backgroundColor: form.surfaceColor }}
            >
              <div className="h-11 bg-white border-b border-slate-200 px-4 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  {form.logoUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={form.logoUrl}
                      alt="Preview logo"
                      className="h-7 w-7 rounded-lg object-contain border border-slate-200 p-0.5"
                    />
                  ) : (
                    <BrandMark size="sm" />
                  )}
                  <span className="font-semibold text-xs text-slate-900">{form.appName}</span>
                </div>
                <span
                  className="px-2 py-0.5 rounded text-[10px] font-semibold text-white"
                  style={{ backgroundColor: form.primaryColor }}
                >
                  New Session
                </span>
              </div>
              <div className="p-4 text-[11px] text-slate-500">{form.tagline}</div>
            </div>

            {/* Candidate IDE Header Preview */}
            <div
              className="rounded-xl border border-slate-800 overflow-hidden text-slate-100"
              style={{ backgroundColor: form.ideSurfaceColor }}
            >
              <div className="h-11 border-b border-slate-800 px-4 flex items-center justify-between">
                <span className="font-semibold text-xs">{form.appName} • Workspace</span>
                <div className="flex items-center gap-2">
                  <span
                    className="px-2 py-1 rounded text-[10px] font-semibold text-white"
                    style={{ backgroundColor: form.accentColor }}
                  >
                    Run Tests
                  </span>
                  <span
                    className="px-2 py-1 rounded text-[10px] font-semibold text-white"
                    style={{ backgroundColor: form.primaryColor }}
                  >
                    Submit
                  </span>
                </div>
              </div>
              <div className="p-4 font-mono text-[11px] text-slate-400">
                Candidate Lobby, IDE Workspace, and exported viewer.html inherit this palette automatically.
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
