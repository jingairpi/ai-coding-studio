"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";

const MonacoEditor = dynamic(() => import("@monaco-editor/react"), {
  ssr: false,
});

interface CodeEditorProps {
  value: string;
  language: string;
  readOnly?: boolean;
  onChange?: (val: string) => void;
  onSelectionChange?: (selectedText: string) => void;
  onLargePaste?: (charCount: number) => void;
  testId?: string;
}

function mapLanguage(lang: string): string {
  if (lang === "python") return "python";
  if (lang === "typescript") return "typescript";
  if (lang === "go") return "go";
  if (lang.endsWith(".md")) return "markdown";
  return "plaintext";
}

export function CodeEditor({
  value,
  language,
  readOnly = false,
  onChange,
  onSelectionChange,
  onLargePaste,
  testId = "code-editor",
}: CodeEditorProps) {
  const [monacoReady, setMonacoReady] = useState(false);
  const [plainMode, setPlainMode] = useState(false);

  // If Monaco CDN is unreachable (e.g. offline sandbox), cleanly expose plain code editor
  useEffect(() => {
    const timer = setTimeout(() => {
      if (!monacoReady) {
        setPlainMode(true);
      }
    }, 3500);
    return () => clearTimeout(timer);
  }, [monacoReady]);

  if (plainMode) {
    return (
      <div className="relative h-full w-full flex flex-col bg-[#0f172a]">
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
    <div className="relative h-full w-full bg-[#1e1e1e]" data-testid={testId}>
      <MonacoEditor
        height="100%"
        language={mapLanguage(language)}
        theme="vs-dark"
        value={value}
        options={{
          readOnly,
          minimap: { enabled: false },
          fontSize: 13,
          lineHeight: 20,
          scrollBeyondLastLine: false,
          tabSize: 2,
          wordWrap: "on",
          automaticLayout: true,
          padding: { top: 12 },
        }}
        onChange={(v) => {
          if (!readOnly && typeof v === "string") onChange?.(v);
        }}
        onMount={(editor) => {
          setMonacoReady(true);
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
  );
}
