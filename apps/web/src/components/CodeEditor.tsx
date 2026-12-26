"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, RotateCcw } from "lucide-react";
import {
  applyDiffHunk,
  computeLineDiffHunks,
  revertDiffHunk,
  type DiffHunk,
} from "@ais/shared";

const MonacoEditor = dynamic(() => import("@monaco-editor/react"), {
  ssr: false,
});

interface CodeEditorProps {
  value: string;
  language: string;
  filePath?: string;
  readOnly?: boolean;
  diffBaseline?: string | null;
  highlightLine?: number | null;
  onChange?: (val: string) => void;
  onSelectionChange?: (selectedText: string) => void;
  onLargePaste?: (charCount: number) => void;
  onKeepHunk?: (hunkId: string, nextBaseline: string) => void;
  onUndoHunk?: (nextContent: string, hunkId: string) => void;
  onKeepAllHunks?: (count: number) => void;
  onUndoAllHunks?: (restoredBaseline: string, count: number) => void;
  testId?: string;
}

function mapLanguage(lang: string): string {
  if (lang === "python") return "python";
  if (lang === "typescript") return "typescript";
  if (lang === "go") return "go";
  if (lang === "markdown" || lang.endsWith(".md")) return "markdown";
  return "plaintext";
}

export function CodeEditor({
  value,
  language,
  filePath,
  readOnly = false,
  diffBaseline = null,
  highlightLine = null,
  onChange,
  onSelectionChange,
  onLargePaste,
  onKeepHunk,
  onUndoHunk,
  onKeepAllHunks,
  onUndoAllHunks,
  testId = "code-editor",
}: CodeEditorProps) {
  const [monacoReady, setMonacoReady] = useState(false);
  const [plainMode, setPlainMode] = useState(false);
  const [keptHunkIds, setKeptHunkIds] = useState<Set<string>>(new Set());

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const editorRef = useRef<any>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const monacoRef = useRef<any>(null);
  const decorationsRef = useRef<string[]>([]);
  const highlightDecorationsRef = useRef<string[]>([]);
  const viewZonesRef = useRef<string[]>([]);
  const suppressChangeRef = useRef(false);

  // Reset kept hunks when baseline changes (new AI Apply)
  useEffect(() => {
    setKeptHunkIds(new Set());
  }, [diffBaseline]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (!monacoReady) {
        setPlainMode(true);
      }
    }, 3500);
    return () => clearTimeout(timer);
  }, [monacoReady]);

  // Preserve native Ctrl/Cmd+Z undo stack via executeEdits on external updates
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || plainMode) return;
    const model = editor.getModel();
    if (!model) return;
    if (model.getValue() !== value) {
      suppressChangeRef.current = true;
      const pos = editor.getPosition();
      if (readOnly) {
        model.setValue(value);
      } else {
        editor.executeEdits("ais-external", [
          {
            range: model.getFullModelRange(),
            text: value,
            forceMoveMarkers: true,
          },
        ]);
        editor.pushUndoStop();
      }
      if (pos) editor.setPosition(pos);
      suppressChangeRef.current = false;
    }
  }, [value, readOnly, plainMode]);

  const allHunks = useMemo<DiffHunk[]>(() => {
    if (diffBaseline === null || readOnly) return [];
    return computeLineDiffHunks(diffBaseline, value);
  }, [diffBaseline, value, readOnly]);

  const activeHunks = useMemo(
    () => allHunks.filter((h) => !keptHunkIds.has(h.id)),
    [allHunks, keptHunkIds]
  );

  // Apply green line highlights & red removed-line view zones inside Monaco
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || plainMode) return;

    const nextDecorations = activeHunks
      .filter((h) => h.addedLines.length > 0)
      .map((h) => ({
        range: new monaco.Range(h.afterStartLine, 1, h.afterEndLine, 1),
        options: {
          isWholeLine: true,
          className: "ais-hunk-added-line",
        },
      }));

    decorationsRef.current = editor.deltaDecorations(decorationsRef.current, nextDecorations);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    editor.changeViewZones((accessor: any) => {
      for (const zId of viewZonesRef.current) {
        accessor.removeZone(zId);
      }
      viewZonesRef.current = [];
      for (const h of activeHunks) {
        if (h.removedLines.length === 0) continue;
        const domNode = document.createElement("div");
        domNode.style.cssText =
          "background:rgba(239,68,68,0.16);color:#fca5a5;font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;line-height:20px;padding-left:16px;border-left:3px solid #ef4444;overflow:hidden;";
        domNode.textContent = h.removedLines.map((l) => `- ${l}`).join("\n");
        domNode.style.whiteSpace = "pre";
        const zoneId = accessor.addZone({
          afterLineNumber: Math.max(0, h.afterStartLine - 1),
          heightInLines: h.removedLines.length,
          domNode,
        });
        viewZonesRef.current.push(zoneId);
      }
    });
  }, [activeHunks, plainMode]);

  // Scroll & spotlight an evidence citation line when requested by Interviewer Console
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || plainMode) return;
    if (!highlightLine || highlightLine < 1) {
      highlightDecorationsRef.current = editor.deltaDecorations(
        highlightDecorationsRef.current,
        []
      );
      return;
    }
    const model = editor.getModel();
    const maxLine = model ? model.getLineCount() : highlightLine;
    const targetLine = Math.min(highlightLine, Math.max(1, maxLine));
    editor.revealLineInCenter(targetLine);
    highlightDecorationsRef.current = editor.deltaDecorations(highlightDecorationsRef.current, [
      {
        range: new monaco.Range(targetLine, 1, targetLine, 1),
        options: {
          isWholeLine: true,
          className: "ais-evidence-highlight-line",
        },
      },
    ]);
  }, [highlightLine, value, plainMode, monacoReady]);

  function handleKeepSingle(hunk: DiffHunk) {
    if (diffBaseline === null) return;
    const rawIndex = allHunks.findIndex((h) => h.id === hunk.id);
    if (rawIndex < 0) return;
    const nextBaseline = applyDiffHunk(diffBaseline, value, rawIndex);
    onKeepHunk?.(hunk.id, nextBaseline);
  }

  function handleUndoSingle(hunk: DiffHunk) {
    if (diffBaseline === null) return;
    const rawIndex = allHunks.findIndex((h) => h.id === hunk.id);
    if (rawIndex < 0) return;
    const nextContent = revertDiffHunk(diffBaseline, value, rawIndex);
    onUndoHunk?.(nextContent, hunk.id);
  }

  function handleKeepAll() {
    const count = activeHunks.length;
    if (count === 0) return;
    onKeepAllHunks?.(count);
  }

  function handleUndoAll() {
    if (diffBaseline === null || activeHunks.length === 0) return;
    // Because Keep advances diffBaseline immediately, restoring diffBaseline
    // reverts ONLY unresolved hunks while preserving every previously-Kept hunk.
    onUndoAllHunks?.(diffBaseline, activeHunks.length);
  }

  const diffReviewStrip = !readOnly && activeHunks.length > 0 && (
    <div
      data-testid="ai-hunk-review-bar"
      className="shrink-0 bg-slate-900 border-b border-indigo-500/40 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold text-indigo-300">
          AI Diff Review ({activeHunks.length} hunk{activeHunks.length > 1 ? "s" : ""}):
        </span>
        {activeHunks.slice(0, 4).map((hunk, i) => (
          <span
            key={hunk.id}
            className="inline-flex items-center gap-1 rounded bg-slate-800 border border-slate-700 px-1.5 py-0.5 font-mono text-slate-200"
          >
            <span>
              L{hunk.afterStartLine}{" "}
              <span className="text-emerald-400">+{hunk.addedLines.length}</span>/
              <span className="text-rose-400">-{hunk.removedLines.length}</span>
            </span>
            <button
              type="button"
              data-testid={`hunk-keep-${i}`}
              onClick={() => handleKeepSingle(hunk)}
              className="rounded bg-emerald-600 hover:bg-emerald-500 text-white px-1.5 py-0.5 text-[10px] font-sans font-medium cursor-pointer"
            >
              Keep
            </button>
            <button
              type="button"
              data-testid={`hunk-undo-${i}`}
              onClick={() => handleUndoSingle(hunk)}
              className="rounded bg-rose-600/80 hover:bg-rose-500 text-white px-1.5 py-0.5 text-[10px] font-sans font-medium cursor-pointer"
            >
              Undo
            </button>
          </span>
        ))}
      </div>

      <div className="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="hunk-keep-all"
          onClick={handleKeepAll}
          className="inline-flex items-center gap-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white px-2 py-0.5 font-medium cursor-pointer"
        >
          <Check className="h-3 w-3" /> Keep All
        </button>
        <button
          type="button"
          data-testid="hunk-undo-all"
          onClick={handleUndoAll}
          className="inline-flex items-center gap-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-100 px-2 py-0.5 font-medium cursor-pointer"
        >
          <RotateCcw className="h-3 w-3" /> Undo All
        </button>
      </div>
    </div>
  );

  if (plainMode) {
    return (
      <div className="relative h-full w-full flex flex-col bg-[#0f172a]">
        {diffReviewStrip}
        <div className="flex items-center justify-between px-3 py-1 bg-slate-900 border-b border-slate-800 text-[11px] text-slate-400">
          <span>Editor ({language})</span>
          <button
            type="button"
            onClick={() => setPlainMode(false)}
            className="text-indigo-400 hover:text-indigo-300 cursor-pointer"
          >
            Switch to Monaco
          </button>
        </div>
        <textarea
          data-testid={testId}
          value={value}
          readOnly={readOnly}
          spellCheck={false}
          onChange={(e) => onChange?.(e.target.value)}
          onPaste={(e) => {
            const pasted = e.clipboardData?.getData("text") || "";
            if (pasted.length >= 180) onLargePaste?.(pasted.length);
          }}
          onSelect={(e) => {
            const el = e.currentTarget;
            const selected = el.value.slice(el.selectionStart, el.selectionEnd);
            onSelectionChange?.(selected);
          }}
          className="flex-1 w-full resize-none bg-[#0f172a] text-slate-100 font-mono text-xs leading-6 p-4 focus:outline-none"
        />
      </div>
    );
  }

  return (
    <div className="relative h-full w-full flex flex-col bg-[#1e1e1e]" data-testid={testId}>
      {diffReviewStrip}
      <div className="flex-1 min-h-0">
        <MonacoEditor
          height="100%"
          path={filePath}
          language={mapLanguage(language)}
          theme="vs-dark"
          defaultValue={value}
          options={{
            readOnly,
            minimap: { enabled: false },
            fontSize: 13,
            lineHeight: 20,
            scrollBeyondLastLine: false,
            tabSize: 2,
            wordWrap: "on",
            automaticLayout: true,
            padding: { top: 10 },
          }}
          onChange={(v) => {
            if (!suppressChangeRef.current && !readOnly && typeof v === "string") {
              onChange?.(v);
            }
          }}
          onMount={(editor, monaco) => {
            editorRef.current = editor;
            monacoRef.current = monaco;
            setMonacoReady(true);
            if (editor.getValue() !== value) {
              suppressChangeRef.current = true;
              editor.setValue(value);
              suppressChangeRef.current = false;
            }
            editor.onDidChangeCursorSelection(() => {
              const model = editor.getModel();
              const sel = editor.getSelection();
              if (model && sel) {
                onSelectionChange?.(model.getValueInRange(sel));
              }
            });
            editor.onDidPaste((e) => {
              const model = editor.getModel();
              if (model) {
                const text = model.getValueInRange(e.range);
                if (text.length >= 180) onLargePaste?.(text.length);
              }
            });
          }}
        />
      </div>
    </div>
  );
}
