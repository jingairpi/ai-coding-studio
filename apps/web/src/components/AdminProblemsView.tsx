"use client";

import { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileJson,
  Pencil,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";

interface RubricDimForm {
  key: string;
  name: string;
  description: string;
  weight: number;
  phaseId?: string;
  anchors: { "1": string; "2": string; "3": string; "4": string };
}

interface RubricTemplateItem {
  id: string;
  name: string;
  description: string;
  dimensions: RubricDimForm[];
}

interface CodeFileForm {
  path: string;
  content: string;
  readOnly?: boolean;
  phaseId?: string;
}

interface ProblemItem {
  id: string;
  slug: string;
  title: string;
  descriptionMd: string;
  assistantContext: string;
  language: "python" | "typescript" | "go";
  difficulty: "EASY" | "MEDIUM" | "HARD";
  defaultDurationMin: number;
  version: number;
  sessionCount: number;
  starterFiles: CodeFileForm[];
  visibleTests: CodeFileForm[];
  hiddenTests: CodeFileForm[];
  hiddenPhases: Array<{ id: string; title: string; files: CodeFileForm[] }>;
  rubric: RubricDimForm[];
}

interface ImportPreview {
  action: "CREATE" | "UPDATE" | "UNCHANGED";
  summary: {
    slug: string;
    title: string;
    language: string;
    difficulty: string;
    starterFilesCount: number;
    visibleTestsCount: number;
    hiddenTestsCount: number;
    hiddenPhasesCount: number;
    rubricDimensionCount: number;
    existingVersion: number | null;
    nextVersion: number;
  };
}

const INITIAL_RUBRIC: RubricDimForm[] = [
  {
    key: "correctness",
    name: "Functional Correctness",
    description: "Passes visible and hidden edge cases cleanly",
    weight: 50,
    anchors: {
      "1": "Fails core visible tests or breaks fundamental invariants.",
      "2": "Passes basic visible cases but misses hidden edge cases.",
      "3": "Passes nearly all visible and hidden tests cleanly.",
      "4": "Passes all visible and hidden tests with airtight edge-case handling.",
    },
  },
  {
    key: "ai_collaboration",
    name: "AI Collaboration",
    description: "Effective prompting and critical verification of generated diffs",
    weight: 30,
    anchors: {
      "1": "Blindly copy-pastes AI output without verifying.",
      "2": "Uses broad prompts with minimal review of AI edits.",
      "3": "Frames context cleanly and tests applied AI code iteratively.",
      "4": "Directs AI strategically and critically audits every diff hunk.",
    },
  },
  {
    key: "code_quality",
    name: "Code Quality",
    description: "Clean, readable, maintainable design",
    weight: 20,
    anchors: {
      "1": "Fragile or tangled implementation with poor readability.",
      "2": "Acceptable structure with minor duplication or rough edges.",
      "3": "Clean, readable, well-structured code.",
      "4": "Exemplary modular design with crisp abstractions.",
    },
  },
];

export function AdminProblemsView() {
  const [problems, setProblems] = useState<ProblemItem[]>([]);
  const [rubricTemplates, setRubricTemplates] = useState<RubricTemplateItem[]>([]);
  const [leftTab, setLeftTab] = useState<"author" | "import">("author");
  const [editingProblemId, setEditingProblemId] = useState<string | null>(null);
  const [editingOriginalStarterPath, setEditingOriginalStarterPath] = useState<string | null>(null);

  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [language, setLanguage] = useState<"python" | "typescript" | "go">("python");
  const [difficulty, setDifficulty] = useState<"EASY" | "MEDIUM" | "HARD">("MEDIUM");
  const [durationMin, setDurationMin] = useState(45);
  const [descriptionMd, setDescriptionMd] = useState(
    "# Custom Coding Challenge\n\nImplement the requested functionality and handle edge cases."
  );
  const [assistantContext, setAssistantContext] = useState("");
  const [starterPath, setStarterPath] = useState("solution.py");
  const [starterContent, setStarterContent] = useState("def solve(x: int) -> int:\n    return x\n");
  const [visibleTestContent, setVisibleTestContent] = useState(
    "import unittest\nfrom solution import solve\n\nclass TestVisible(unittest.TestCase):\n    def test_basic(self):\n        self.assertEqual(solve(2), 4)\n"
  );
  const [hiddenTestContent, setHiddenTestContent] = useState(
    "import unittest\nfrom solution import solve\n\nclass TestHidden(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(solve(0), 0)\n"
  );
  const [rubric, setRubric] = useState<RubricDimForm[]>(INITIAL_RUBRIC);
  const [expandedDimIdx, setExpandedDimIdx] = useState<number | null>(null);

  const [importJsonText, setImportJsonText] = useState("");
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [importing, setImporting] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const [probRes, rubRes] = await Promise.all([
      fetch("/api/admin/problems"),
      fetch("/api/admin/rubrics"),
    ]);
    if (probRes.ok) {
      const d = await probRes.json();
      setProblems(d.problems || []);
    }
    if (rubRes.ok) {
      const d = await rubRes.json();
      setRubricTemplates(d.templates || []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const totalWeight = rubric.reduce((acc, r) => acc + Number(r.weight || 0), 0);

  function resetForm() {
    setEditingProblemId(null);
    setEditingOriginalStarterPath(null);
    setSlug("");
    setTitle("");
    setLanguage("python");
    setDifficulty("MEDIUM");
    setDurationMin(45);
    setDescriptionMd("# Custom Coding Challenge\n\nImplement the requested functionality and handle edge cases.");
    setAssistantContext("");
    setStarterPath("solution.py");
    setStarterContent("def solve(x: int) -> int:\n    return x\n");
    setVisibleTestContent(
      "import unittest\nfrom solution import solve\n\nclass TestVisible(unittest.TestCase):\n    def test_basic(self):\n        self.assertEqual(solve(2), 4)\n"
    );
    setHiddenTestContent(
      "import unittest\nfrom solution import solve\n\nclass TestHidden(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(solve(0), 0)\n"
    );
    setRubric(INITIAL_RUBRIC);
    setExpandedDimIdx(null);
  }

  function startEdit(p: ProblemItem) {
    setLeftTab("author");
    setError(null);
    setNotice(null);
    setEditingProblemId(p.id);
    setSlug(p.slug);
    setTitle(p.title);
    setLanguage(p.language);
    setDifficulty(p.difficulty);
    setDurationMin(p.defaultDurationMin);
    setDescriptionMd(p.descriptionMd);
    setAssistantContext(p.assistantContext || "");
    const firstEditable = p.starterFiles.find((f) => !f.readOnly) ?? p.starterFiles[0];
    setEditingOriginalStarterPath(firstEditable?.path ?? null);
    setStarterPath(firstEditable?.path ?? "solution.py");
    setStarterContent(firstEditable?.content ?? "");
    setVisibleTestContent(p.visibleTests[0]?.content ?? "");
    setHiddenTestContent(p.hiddenTests[0]?.content ?? "");
    setRubric(p.rubric);
    setExpandedDimIdx(null);
  }

  function applyRubricTemplate(templateId: string) {
    const tpl = rubricTemplates.find((t) => t.id === templateId);
    if (!tpl) return;
    setRubric(tpl.dimensions.map((d) => ({ ...d, anchors: { ...d.anchors } })));
    setNotice(`Applied standardized rubric template "${tpl.name}".`);
  }

  async function handleSaveProblem(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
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

      if (editingProblemId) {
        const existing = problems.find((p) => p.id === editingProblemId);
        // Preserve multi-file structures and existing phaseId metadata on edit
        const matchStarterPath = editingOriginalStarterPath ?? starterPath;
        const starterFiles =
          existing && existing.starterFiles.length > 1
            ? existing.starterFiles.map((f) =>
                f.path === matchStarterPath ? { ...f, path: starterPath, content: starterContent } : f
              )
            : language === "go"
              ? [
                  { path: "go.mod", content: `module exercise/${slug || "challenge"}\n\ngo 1.22\n`, readOnly: true },
                  { path: starterPath, content: starterContent, readOnly: false },
                ]
              : [{ path: starterPath, content: starterContent, readOnly: false }];

        const visibleTests =
          existing && existing.visibleTests.length > 0
            ? existing.visibleTests.map((f, i) =>
                i === 0 ? { ...f, content: visibleTestContent, readOnly: true } : f
              )
            : [{ path: visPath, content: visibleTestContent, readOnly: true }];

        const hiddenTests =
          existing && existing.hiddenTests.length > 1
            ? existing.hiddenTests.map((f, i) =>
                i === 0 ? { ...f, content: hiddenTestContent, readOnly: true } : f
              )
            : hiddenTestContent.trim()
              ? [
                  {
                    ...(existing?.hiddenTests[0] ?? {}),
                    path: existing?.hiddenTests[0]?.path ?? hidPath,
                    content: hiddenTestContent,
                    readOnly: true,
                  },
                ]
              : [];

        const res = await fetch(`/api/admin/problems/${editingProblemId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            slug,
            title,
            language,
            difficulty,
            defaultDurationMin: durationMin,
            descriptionMd,
            assistantContext,
            starterFiles,
            visibleTests,
            hiddenTests,
            rubric,
          }),
        });
        const d = await res.json();
        if (!res.ok) {
          setError(d.error || "Failed to update problem");
          return;
        }
        setNotice(
          d.unchanged
            ? `No changes detected for "${d.problem.slug}" (still v${d.problem.version}).`
            : `Updated "${d.problem.slug}" to v${d.problem.version}.`
        );
        resetForm();
        await load();
        return;
      }

      const starterFiles: CodeFileForm[] =
        language === "go"
          ? [
              { path: "go.mod", content: `module exercise/${slug || "challenge"}\n\ngo 1.22\n`, readOnly: true },
              { path: starterPath, content: starterContent, readOnly: false },
            ]
          : [{ path: starterPath, content: starterContent, readOnly: false }];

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
          assistantContext,
          starterFiles,
          visibleTests: [{ path: visPath, content: visibleTestContent, readOnly: true }],
          hiddenTests: hiddenTestContent.trim()
            ? [{ path: hidPath, content: hiddenTestContent, readOnly: true }]
            : [],
          rubric,
        }),
      });
      const d = await res.json();
      if (!res.ok) {
        setError(d.error || "Failed to create problem");
        return;
      }
      setNotice(`Created "${d.problem.slug}" (v${d.problem.version}).`);
      resetForm();
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function runImport(dryRun: boolean) {
    setError(null);
    setNotice(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(importJsonText);
    } catch {
      setError("Invalid JSON syntax. Please paste a valid ExercisePackage JSON document.");
      return;
    }
    setImporting(true);
    try {
      const res = await fetch(`/api/admin/problems/import${dryRun ? "?dryRun=1" : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed),
      });
      const d = await res.json();
      if (!res.ok) {
        setImportPreview(null);
        setError(d.error || "Exercise validation/import failed");
        return;
      }
      if (dryRun) {
        setImportPreview({ action: d.action, summary: d.summary });
      } else {
        setImportPreview(null);
        setImportJsonText("");
        setNotice(
          `Exercise "${d.summary.slug}" ${d.action.toLowerCase()} (v${d.summary.nextVersion}).`
        );
        await load();
      }
    } finally {
      setImporting(false);
    }
  }

  async function handleDeleteProblem(p: ProblemItem) {
    setError(null);
    setNotice(null);
    const res = await fetch(`/api/admin/problems/${p.id}`, { method: "DELETE" });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error || "Failed to delete problem");
      return;
    }
    if (editingProblemId === p.id) resetForm();
    setNotice(`Deleted problem "${p.slug}".`);
    await load();
  }

  function handleJsonFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setImportJsonText(reader.result);
        setImportPreview(null);
        setError(null);
      }
    };
    reader.readAsText(file);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900 flex items-center gap-2">
          <BookOpen className="h-6 w-6 text-indigo-600" />
          Coding Problems &amp; Standardized Rubrics
        </h1>
        <p className="text-sm text-slate-500 mt-0.5">
          Author, import, export, and version multi-file interview exercises with reusable 100%-weighted rubric templates.
        </p>
      </div>

      {error && (
        <div
          data-testid="problems-error-banner"
          className="rounded-lg bg-rose-50 border border-rose-200 px-3.5 py-2.5 text-xs text-rose-700"
        >
          {error}
        </div>
      )}
      {notice && (
        <div
          data-testid="problems-notice-banner"
          className="rounded-lg bg-emerald-50 border border-emerald-200 px-3.5 py-2.5 text-xs text-emerald-800 flex items-center gap-2"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-6 bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="flex border-b border-slate-200 bg-slate-50 text-xs font-medium">
            <button
              type="button"
              data-testid="tab-author-problem"
              onClick={() => setLeftTab("author")}
              className={`flex-1 py-2.5 px-3 flex items-center justify-center gap-1.5 cursor-pointer border-b-2 ${
                leftTab === "author"
                  ? "border-indigo-600 text-indigo-700 bg-white"
                  : "border-transparent text-slate-600 hover:text-slate-900"
              }`}
            >
              <Plus className="h-3.5 w-3.5" />
              {editingProblemId ? "Edit Problem" : "Create Problem"}
            </button>
            <button
              type="button"
              data-testid="tab-import-json"
              onClick={() => setLeftTab("import")}
              className={`flex-1 py-2.5 px-3 flex items-center justify-center gap-1.5 cursor-pointer border-b-2 ${
                leftTab === "import"
                  ? "border-indigo-600 text-indigo-700 bg-white"
                  : "border-transparent text-slate-600 hover:text-slate-900"
              }`}
            >
              <FileJson className="h-3.5 w-3.5" />
              Import Exercise JSON
            </button>
          </div>

          {leftTab === "import" ? (
            <div className="p-5 space-y-3.5 text-xs">
              <div className="flex items-center justify-between">
                <p className="text-slate-600">
                  Paste or upload a standardized <code className="font-mono">ExercisePackage</code> JSON (supports{" "}
                  <code className="font-mono">rubricRef</code> templates).
                </p>
                <label className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 px-2.5 py-1.5 font-medium text-slate-700 cursor-pointer shrink-0">
                  <Upload className="h-3.5 w-3.5" />
                  Load .json
                  <input
                    type="file"
                    accept="application/json,.json"
                    onChange={handleJsonFileUpload}
                    className="hidden"
                  />
                </label>
              </div>

              <textarea
                data-testid="import-json-textarea"
                rows={12}
                value={importJsonText}
                onChange={(e) => {
                  setImportJsonText(e.target.value);
                  setImportPreview(null);
                }}
                placeholder='{"slug":"rate-limiter","title":"Token Bucket Rate Limiter","language":"python","difficulty":"MEDIUM","descriptionMd":"# Rate Limiter\n...","starterFiles":[...],"visibleTests":[...],"rubricRef":"backend-systems"}'
                className="w-full rounded-lg border border-slate-300 p-2.5 font-mono text-[11px]"
              />

              {importPreview && (
                <div
                  data-testid="import-preview-card"
                  className="rounded-lg bg-indigo-50 border border-indigo-200 p-3 space-y-1 text-indigo-950"
                >
                  <div className="font-semibold flex items-center justify-between">
                    <span>
                      Dry-Run Validated: {importPreview.summary.title} ({importPreview.summary.slug})
                    </span>
                    <span className="px-2 py-0.5 rounded bg-indigo-600 text-white text-[10px]">
                      {importPreview.action} → v{importPreview.summary.nextVersion}
                    </span>
                  </div>
                  <div className="text-[11px] text-indigo-800">
                    {importPreview.summary.language.toUpperCase()} • {importPreview.summary.difficulty} •{" "}
                    {importPreview.summary.starterFilesCount} starter file(s) •{" "}
                    {importPreview.summary.visibleTestsCount} visible test(s) •{" "}
                    {importPreview.summary.hiddenTestsCount} hidden test(s) •{" "}
                    {importPreview.summary.hiddenPhasesCount} hidden phase(s) •{" "}
                    {importPreview.summary.rubricDimensionCount} rubric dimensions
                  </div>
                </div>
              )}

              <div className="flex gap-2">
                <button
                  type="button"
                  data-testid="import-validate-btn"
                  disabled={importing || !importJsonText.trim()}
                  onClick={() => void runImport(true)}
                  className="flex-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-800 py-2 font-medium cursor-pointer"
                >
                  Validate Preview
                </button>
                <button
                  type="button"
                  data-testid="import-commit-btn"
                  disabled={importing || !importJsonText.trim()}
                  onClick={() => void runImport(false)}
                  className="flex-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white py-2 font-medium cursor-pointer"
                >
                  {importing ? "Importing..." : "Import Exercise"}
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSaveProblem} className="p-5 space-y-3.5 text-xs">
              {editingProblemId && (
                <div className="flex items-center justify-between rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-amber-900">
                  <span>
                    Editing existing problem <strong className="font-mono">{slug}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={resetForm}
                    className="inline-flex items-center gap-1 text-amber-800 hover:text-amber-950 font-medium cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" /> Cancel
                  </button>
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
                    disabled={Boolean(editingProblemId)}
                    value={language}
                    onChange={(e) => {
                      const lang = e.target.value as "python" | "typescript" | "go";
                      setLanguage(lang);
                      setStarterPath(
                        lang === "python"
                          ? "solution.py"
                          : lang === "typescript"
                            ? "src/solution.ts"
                            : "solution.go"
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
                <label className="block font-medium text-slate-700 mb-1">
                  Problem Statement (Markdown)
                </label>
                <textarea
                  rows={3}
                  value={descriptionMd}
                  onChange={(e) => setDescriptionMd(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 p-2 font-mono"
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Assistant Context (Optional architectural summary for AI assistant)
                </label>
                <input
                  value={assistantContext}
                  onChange={(e) => setAssistantContext(e.target.value)}
                  placeholder="Files and runtime overview without spoiling solutions..."
                  className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </div>

              <div className="grid grid-cols-1 gap-2">
                <label className="block font-medium text-slate-700">
                  Primary Editable Starter File Path &amp; Content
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
                  <label className="block font-medium text-slate-700 mb-1">
                    Visible Test Suite
                    {editingProblemId &&
                      problems.find((p) => p.id === editingProblemId)?.visibleTests[0]?.path && (
                        <span className="ml-1 font-mono text-[10px] text-slate-500">
                          ({problems.find((p) => p.id === editingProblemId)?.visibleTests[0]?.path})
                        </span>
                      )}
                  </label>
                  <textarea
                    rows={4}
                    value={visibleTestContent}
                    onChange={(e) => setVisibleTestContent(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 p-2 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    Hidden Test Suite (Protected)
                    {editingProblemId &&
                      problems.find((p) => p.id === editingProblemId)?.hiddenTests[0]?.path && (
                        <span className="ml-1 font-mono text-[10px] text-slate-500">
                          ({problems.find((p) => p.id === editingProblemId)?.hiddenTests[0]?.path}
                          {(problems.find((p) => p.id === editingProblemId)?.hiddenTests.length ?? 0) > 1
                            ? ` + ${(problems.find((p) => p.id === editingProblemId)?.hiddenTests.length ?? 1) - 1} more preserved`
                            : ""}
                          )
                        </span>
                      )}
                  </label>
                  <textarea
                    rows={4}
                    value={hiddenTestContent}
                    onChange={(e) => setHiddenTestContent(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 p-2 font-mono"
                  />
                </div>
              </div>

              {/* Standardized Rubric Builder */}
              <div className="pt-2 border-t border-slate-100 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-800">
                    Weighted Rubric (Total:{" "}
                    <span
                      className={
                        Math.abs(totalWeight - 100) < 0.01 ? "text-emerald-600" : "text-rose-600"
                      }
                    >
                      {totalWeight}%
                    </span>
                    )
                  </span>
                  <div className="flex items-center gap-2">
                    {rubricTemplates.length > 0 && (
                      <select
                        data-testid="rubric-template-select"
                        defaultValue=""
                        onChange={(e) => {
                          if (e.target.value) {
                            applyRubricTemplate(e.target.value);
                            e.target.value = "";
                          }
                        }}
                        className="rounded border border-indigo-200 bg-indigo-50 text-indigo-800 px-2 py-1 text-[11px] font-medium"
                      >
                        <option value="">Apply Rubric Template…</option>
                        {rubricTemplates.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name} ({t.id})
                          </option>
                        ))}
                      </select>
                    )}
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
                            anchors: {
                              "1": "Does not meet expectations",
                              "2": "Partially meets expectations",
                              "3": "Meets expectations",
                              "4": "Exceeds expectations",
                            },
                          },
                        ])
                      }
                      className="text-indigo-600 font-medium cursor-pointer"
                    >
                      + Add Dimension
                    </button>
                  </div>
                </div>

                {rubric.map((dim, i) => {
                  const isExpanded = expandedDimIdx === i;
                  return (
                    <div
                      key={i}
                      className="bg-slate-50 p-2 rounded-lg border border-slate-200 space-y-2"
                    >
                      <div className="grid grid-cols-12 gap-1.5 items-center">
                        <input
                          value={dim.key}
                          onChange={(e) =>
                            setRubric((prev) =>
                              prev.map((d, idx) => (idx === i ? { ...d, key: e.target.value } : d))
                            )
                          }
                          placeholder="key"
                          className="col-span-3 rounded border border-slate-300 px-2 py-1 font-mono bg-white"
                        />
                        <input
                          value={dim.name}
                          onChange={(e) =>
                            setRubric((prev) =>
                              prev.map((d, idx) => (idx === i ? { ...d, name: e.target.value } : d))
                            )
                          }
                          placeholder="Dimension name"
                          className="col-span-5 rounded border border-slate-300 px-2 py-1 bg-white"
                        />
                        <input
                          type="number"
                          value={dim.weight}
                          onChange={(e) =>
                            setRubric((prev) =>
                              prev.map((d, idx) =>
                                idx === i ? { ...d, weight: Number(e.target.value) } : d
                              )
                            )
                          }
                          className="col-span-2 rounded border border-slate-300 px-2 py-1 bg-white"
                        />
                        <button
                          type="button"
                          title="Edit description & 1-4 anchors"
                          onClick={() => setExpandedDimIdx(isExpanded ? null : i)}
                          className="col-span-1 text-slate-500 hover:text-indigo-600 cursor-pointer flex justify-center"
                        >
                          {isExpanded ? (
                            <ChevronUp className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRubric((prev) => prev.filter((_, idx) => idx !== i))}
                          className="col-span-1 text-slate-400 hover:text-rose-600 cursor-pointer flex justify-center"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {isExpanded && (
                        <div className="space-y-1.5 pt-1 border-t border-slate-200">
                          <div className="grid grid-cols-12 gap-2">
                            <input
                              value={dim.description}
                              onChange={(e) =>
                                setRubric((prev) =>
                                  prev.map((d, idx) =>
                                    idx === i ? { ...d, description: e.target.value } : d
                                  )
                                )
                              }
                              placeholder="Dimension description"
                              className="col-span-8 rounded border border-slate-300 px-2 py-1 bg-white"
                            />
                            <input
                              value={dim.phaseId || ""}
                              onChange={(e) =>
                                setRubric((prev) =>
                                  prev.map((d, idx) =>
                                    idx === i
                                      ? { ...d, phaseId: e.target.value.trim() || undefined }
                                      : d
                                  )
                                )
                              }
                              placeholder="Optional phaseId"
                              className="col-span-4 rounded border border-slate-300 px-2 py-1 font-mono bg-white"
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-1.5">
                            {(["1", "2", "3", "4"] as const).map((lvl) => (
                              <input
                                key={lvl}
                                value={dim.anchors[lvl]}
                                onChange={(e) =>
                                  setRubric((prev) =>
                                    prev.map((d, idx) =>
                                      idx === i
                                        ? {
                                            ...d,
                                            anchors: { ...d.anchors, [lvl]: e.target.value },
                                          }
                                        : d
                                    )
                                  )
                                }
                                placeholder={`Anchor ${lvl}/4`}
                                className="rounded border border-slate-300 px-2 py-1 bg-white text-[11px]"
                              />
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <button
                type="submit"
                data-testid="create-problem-submit"
                disabled={saving || Math.abs(totalWeight - 100) > 0.01}
                className="w-full rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white py-2.5 font-medium cursor-pointer"
              >
                {saving
                  ? "Saving Problem..."
                  : editingProblemId
                    ? "Save Problem Changes"
                    : "Create Problem & Rubric"}
              </button>
            </form>
          )}
        </div>

        {/* Problems Catalog */}
        <div className="lg:col-span-6 space-y-3" data-testid="problems-list">
          {problems.map((p) => (
            <div
              key={p.id}
              data-testid={`problem-card-${p.slug}`}
              className="bg-white rounded-xl border border-slate-200 p-4 space-y-2.5 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-semibold text-slate-900 text-sm">{p.title}</div>
                  <div className="text-slate-500 font-mono text-[11px]">
                    {p.slug} • v{p.version} • {p.language.toUpperCase()} • {p.difficulty} •{" "}
                    {p.defaultDurationMin}m • {p.starterFiles.length} files
                    {p.hiddenPhases.length > 0 ? ` • ${p.hiddenPhases.length} phase(s)` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-medium">
                    {p.sessionCount} sessions
                  </span>
                  <button
                    type="button"
                    title="Edit problem & rubric"
                    onClick={() => startEdit(p)}
                    className="p-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 hover:text-indigo-600 cursor-pointer"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <a
                    href={`/api/admin/problems/${p.id}/export`}
                    download={`${p.slug}.exercise.json`}
                    title="Export standardized ExercisePackage JSON"
                    data-testid={`export-problem-${p.slug}`}
                    className="p-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 hover:text-indigo-600"
                  >
                    <Download className="h-3.5 w-3.5" />
                  </a>
                  {p.sessionCount === 0 && (
                    <button
                      type="button"
                      title="Delete unused problem"
                      onClick={() => void handleDeleteProblem(p)}
                      className="p-1.5 rounded-lg border border-slate-200 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {p.rubric.map((d) => (
                  <span
                    key={d.key}
                    className="px-2 py-0.5 rounded bg-indigo-50 border border-indigo-100 text-indigo-800 text-[11px]"
                  >
                    {d.name}: <strong>{d.weight}%</strong>
                    {d.phaseId ? <span className="ml-1 text-indigo-500">[{d.phaseId}]</span> : null}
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
