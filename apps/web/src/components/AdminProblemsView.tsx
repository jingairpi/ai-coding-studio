"use client";

import { useCallback, useEffect, useState } from "react";
import { BookOpen, Plus, Trash2 } from "lucide-react";

interface RubricDimForm {
  key: string;
  name: string;
  description: string;
  weight: number;
  anchors: { "1": string; "2": string; "3": string; "4": string };
}

interface ProblemItem {
  id: string;
  slug: string;
  title: string;
  language: string;
  difficulty: string;
  defaultDurationMin: number;
  version: number;
  sessionCount: number;
  rubric: RubricDimForm[];
}

const INITIAL_RUBRIC: RubricDimForm[] = [
  {
    key: "correctness",
    name: "Functional Correctness",
    description: "Passes visible and hidden edge cases",
    weight: 50,
    anchors: { "1": "Broken", "2": "Partial", "3": "Solid", "4": "Complete" },
  },
  {
    key: "ai_collaboration",
    name: "AI Collaboration",
    description: "Effective prompting and critical verification",
    weight: 30,
    anchors: { "1": "Blind copy", "2": "Basic", "3": "Iterative", "4": "Strategic" },
  },
  {
    key: "code_quality",
    name: "Code Quality",
    description: "Clean, readable, maintainable design",
    weight: 20,
    anchors: { "1": "Messy", "2": "Acceptable", "3": "Clean", "4": "Exemplary" },
  },
];

export function AdminProblemsView() {
  const [problems, setProblems] = useState<ProblemItem[]>([]);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [language, setLanguage] = useState<"python" | "typescript" | "go">("python");
  const [difficulty, setDifficulty] = useState<"EASY" | "MEDIUM" | "HARD">("MEDIUM");
  const [durationMin, setDurationMin] = useState(45);
  const [descriptionMd, setDescriptionMd] = useState(
    "# Custom Coding Challenge\n\nImplement the requested functionality and handle edge cases."
  );
  const [starterPath, setStarterPath] = useState("solution.py");
  const [starterContent, setStarterContent] = useState("def solve(x: int) -> int:\n    return x\n");
  const [visibleTestContent, setVisibleTestContent] = useState(
    "import unittest\nfrom solution import solve\n\nclass TestVisible(unittest.TestCase):\n    def test_basic(self):\n        self.assertEqual(solve(2), 4)\n"
  );
  const [hiddenTestContent, setHiddenTestContent] = useState(
    "import unittest\nfrom solution import solve\n\nclass TestHidden(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(solve(0), 0)\n"
  );
  const [rubric, setRubric] = useState<RubricDimForm[]>(INITIAL_RUBRIC);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/problems");
    if (res.ok) {
      const d = await res.json();
      setProblems(d.problems || []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const totalWeight = rubric.reduce((acc, r) => acc + Number(r.weight || 0), 0);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const visPath =
        language === "python"
          ? "tests/test_visible.py"
          : language === "typescript"
            ? "tests/visible.test.ts"
            : "visible_test.go";
      const hidPath =
        language === "python"
          ? "tests/test_hidden.py"
          : language === "typescript"
            ? "tests/hidden.test.ts"
            : "hidden_test.go";

      const res = await fetch("/api/admin/problems", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug,
          title,
          language,
          difficulty,
          defaultDurationMin: durationMin,
          descriptionMd,
          starterFiles: [{ path: starterPath, content: starterContent, readOnly: false }],
          visibleTests: [{ path: visPath, content: visibleTestContent, readOnly: true }],
          hiddenTests: [{ path: hidPath, content: hiddenTestContent, readOnly: true }],
          rubric,
        }),
      });
      const d = await res.json();
      if (!res.ok) {
        setError(d.error || "Failed to create problem");
        return;
      }
      setSlug("");
      setTitle("");
      await load();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900 flex items-center gap-2">
          <BookOpen className="h-6 w-6 text-indigo-600" />
          Coding Problems &amp; Configurable Rubrics
        </h1>
        <p className="text-sm text-slate-500 mt-0.5">
          Author multi-file starter repositories, separate visible vs. hidden evaluation tests, and configure weighted scoring rubrics.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <form
          onSubmit={handleCreate}
          className="lg:col-span-6 bg-white rounded-xl border border-slate-200 p-5 space-y-3.5 text-xs"
        >
          <h2 className="font-semibold text-sm text-slate-900 flex items-center gap-1.5">
            <Plus className="h-4 w-4 text-indigo-600" /> Create Problem &amp; Rubric
          </h2>
          {error && (
            <div className="rounded-lg bg-rose-50 border border-rose-200 p-2.5 text-rose-700">
              {error}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Slug</label>
              <input
                data-testid="problem-slug-input"
                required
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="py-retry-queue"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Title</label>
              <input
                data-testid="problem-title-input"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Webhook Retry Queue"
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Language</label>
              <select
                value={language}
                onChange={(e) => {
                  const lang = e.target.value as "python" | "typescript" | "go";
                  setLanguage(lang);
                  setStarterPath(
                    lang === "python" ? "solution.py" : lang === "typescript" ? "src/solution.ts" : "solution.go"
                  );
                }}
                className="w-full rounded-lg border border-slate-300 px-2.5 py-2 bg-white"
              >
                <option value="python">Python</option>
                <option value="typescript">TypeScript / JS</option>
                <option value="go">Go</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Difficulty</label>
              <select
                value={difficulty}
                onChange={(e) => setDifficulty(e.target.value as "EASY" | "MEDIUM" | "HARD")}
                className="w-full rounded-lg border border-slate-300 px-2.5 py-2 bg-white"
              >
                <option value="EASY">Easy</option>
                <option value="MEDIUM">Medium</option>
                <option value="HARD">Hard</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Duration (min)</label>
              <input
                type="number"
                min={5}
                max={180}
                value={durationMin}
                onChange={(e) => setDurationMin(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 px-2.5 py-2"
              />
            </div>
          </div>

          <div>
            <label className="block font-medium text-slate-700 mb-1">Problem Statement (Markdown)</label>
            <textarea
              rows={3}
              value={descriptionMd}
              onChange={(e) => setDescriptionMd(e.target.value)}
              className="w-full rounded-lg border border-slate-300 p-2 font-mono"
            />
          </div>

          <div className="grid grid-cols-1 gap-2">
            <label className="block font-medium text-slate-700">
              Starter File Path &amp; Content
            </label>
            <input
              value={starterPath}
              onChange={(e) => setStarterPath(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 font-mono"
            />
            <textarea
              rows={3}
              value={starterContent}
              onChange={(e) => setStarterContent(e.target.value)}
              className="w-full rounded-lg border border-slate-300 p-2 font-mono"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Visible Test Suite</label>
              <textarea
                rows={4}
                value={visibleTestContent}
                onChange={(e) => setVisibleTestContent(e.target.value)}
                className="w-full rounded-lg border border-slate-300 p-2 font-mono"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Hidden Test Suite (Protected)</label>
              <textarea
                rows={4}
                value={hiddenTestContent}
                onChange={(e) => setHiddenTestContent(e.target.value)}
                className="w-full rounded-lg border border-slate-300 p-2 font-mono"
              />
            </div>
          </div>

          {/* Rubric Builder */}
          <div className="pt-2 border-t border-slate-100 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-800">
                Weighted Rubric (Total:{" "}
                <span className={Math.abs(totalWeight - 100) < 0.01 ? "text-emerald-600" : "text-rose-600"}>
                  {totalWeight}%
                </span>
                )
              </span>
              <button
                type="button"
                onClick={() =>
                  setRubric((prev) => [
                    ...prev,
                    {
                      key: `dim_${prev.length + 1}`,
                      name: "New Dimension",
                      description: "Criterion description",
                      weight: 0,
                      anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
                    },
                  ])
                }
                className="text-indigo-600 font-medium cursor-pointer"
              >
                + Add Dimension
              </button>
            </div>

            {rubric.map((dim, i) => (
              <div key={i} className="grid grid-cols-12 gap-2 items-center bg-slate-50 p-2 rounded-lg border border-slate-200">
                <input
                  value={dim.key}
                  onChange={(e) =>
                    setRubric((prev) => prev.map((d, idx) => (idx === i ? { ...d, key: e.target.value } : d)))
                  }
                  placeholder="key"
                  className="col-span-3 rounded border border-slate-300 px-2 py-1 font-mono bg-white"
                />
                <input
                  value={dim.name}
                  onChange={(e) =>
                    setRubric((prev) => prev.map((d, idx) => (idx === i ? { ...d, name: e.target.value } : d)))
                  }
                  placeholder="Dimension name"
                  className="col-span-6 rounded border border-slate-300 px-2 py-1 bg-white"
                />
                <input
                  type="number"
                  value={dim.weight}
                  onChange={(e) =>
                    setRubric((prev) =>
                      prev.map((d, idx) => (idx === i ? { ...d, weight: Number(e.target.value) } : d))
                    )
                  }
                  className="col-span-2 rounded border border-slate-300 px-2 py-1 bg-white"
                />
                <button
                  type="button"
                  onClick={() => setRubric((prev) => prev.filter((_, idx) => idx !== i))}
                  className="col-span-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>

          <button
            type="submit"
            data-testid="create-problem-submit"
            disabled={saving || Math.abs(totalWeight - 100) > 0.01}
            className="w-full rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white py-2.5 font-medium cursor-pointer"
          >
            {saving ? "Saving Problem..." : "Create Problem & Rubric"}
          </button>
        </form>

        {/* Problems Catalog */}
        <div className="lg:col-span-6 space-y-3" data-testid="problems-list">
          {problems.map((p) => (
            <div key={p.id} className="bg-white rounded-xl border border-slate-200 p-4 space-y-2.5 text-xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-semibold text-slate-900 text-sm">{p.title}</div>
                  <div className="text-slate-500 font-mono text-[11px]">
                    {p.slug} • v{p.version} • {p.language.toUpperCase()} • {p.difficulty} • {p.defaultDurationMin}m
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-medium">
                  {p.sessionCount} sessions
                </span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {p.rubric.map((d) => (
                  <span
                    key={d.key}
                    className="px-2 py-0.5 rounded bg-indigo-50 border border-indigo-100 text-indigo-800 text-[11px]"
                  >
                    {d.name}: <strong>{d.weight}%</strong>
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
