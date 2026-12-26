"use client";

import React from "react";

interface MarkdownContentProps {
  content: string;
  variant?: "dark" | "light";
}

function renderInline(text: string, variant: "dark" | "light"): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key++}
          className={
            variant === "dark"
              ? "px-1 py-0.5 rounded bg-slate-800 text-indigo-200 font-mono text-[11px]"
              : "px-1 py-0.5 rounded bg-slate-100 text-indigo-700 font-mono text-[11px]"
          }
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong
          key={key++}
          className={variant === "dark" ? "font-semibold text-white" : "font-semibold text-slate-900"}
        >
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

/**
 * Lightweight, zero-dependency, XSS-safe React Markdown renderer (no raw HTML injection).
 * Supports headings, fenced code blocks, GFM pipe tables, bullet/numbered lists, blockquotes, and inline formatting.
 */
export function MarkdownContent({ content, variant = "dark" }: MarkdownContentProps) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const elements: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  const isDark = variant === "dark";

  while (i < lines.length) {
    const startI = i;
    const line = lines[i];

    // Fenced code block
    if (line.trimStart().startsWith("```")) {
      const lang = line.trimStart().slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      elements.push(
        <div
          key={key++}
          className={`my-2 rounded-lg overflow-hidden border ${
            isDark ? "border-slate-700 bg-slate-950" : "border-slate-200 bg-slate-900"
          }`}
        >
          {lang && (
            <div className="px-2.5 py-1 text-[10px] font-mono text-slate-400 border-b border-slate-800">
              {lang}
            </div>
          )}
          <pre className="p-2.5 overflow-x-auto text-[11px] font-mono text-slate-100 leading-5">
            {codeLines.join("\n")}
          </pre>
        </div>
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      elements.push(
        <hr key={key++} className={isDark ? "my-3 border-slate-800" : "my-3 border-slate-200"} />
      );
      i++;
      continue;
    }

    // Headings (require non-whitespace heading text; empty "# " falls through cleanly as text)
    const headingMatch = /^(#{1,3})\s+(\S.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const cls =
        level === 1
          ? `text-sm font-bold mt-3 mb-1.5 ${isDark ? "text-white" : "text-slate-900"}`
          : level === 2
            ? `text-[13px] font-semibold mt-3 mb-1 ${isDark ? "text-indigo-200" : "text-slate-900"}`
            : `text-xs font-semibold mt-2.5 mb-1 ${isDark ? "text-slate-100" : "text-slate-800"}`;
      elements.push(
        <div key={key++} className={cls}>
          {renderInline(text, variant)}
        </div>
      );
      i++;
      continue;
    }

    // GFM table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?\s*[:\-]+[\s|:\-]*$/.test(lines[i + 1])
    ) {
      const splitCells = (row: string) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = splitCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(splitCells(lines[i]));
        i++;
      }
      elements.push(
        <div key={key++} className="my-2 overflow-x-auto">
          <table
            className={`w-full border-collapse text-[11px] ${
              isDark ? "border border-slate-800" : "border border-slate-200"
            }`}
          >
            <thead>
              <tr className={isDark ? "bg-slate-800/70 text-slate-200" : "bg-slate-100 text-slate-800"}>
                {headers.map((h, hi) => (
                  <th
                    key={hi}
                    className={`px-2 py-1 text-left font-semibold ${
                      isDark ? "border border-slate-700" : "border border-slate-200"
                    }`}
                  >
                    {renderInline(h, variant)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {r.map((cell, ci) => (
                    <td
                      key={ci}
                      className={`px-2 py-1 ${
                        isDark ? "border border-slate-800 text-slate-300" : "border border-slate-200 text-slate-700"
                      }`}
                    >
                      {renderInline(cell, variant)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Blockquote
    if (line.trimStart().startsWith("> ")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith("> ")) {
        quoteLines.push(lines[i].trimStart().slice(2));
        i++;
      }
      elements.push(
        <blockquote
          key={key++}
          className={`my-2 pl-2.5 border-l-2 italic ${
            isDark
              ? "border-indigo-500/70 text-slate-300"
              : "border-indigo-400 text-slate-600"
          }`}
        >
          {quoteLines.map((ql, qIdx) => (
            <div key={qIdx}>{renderInline(ql, variant)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      elements.push(
        <ul key={key++} className="my-1.5 list-disc pl-4 space-y-1">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, variant)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      elements.push(
        <ol key={key++} className="my-1.5 list-decimal pl-4 space-y-1">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, variant)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trimStart().startsWith("```") &&
      !/^(#{1,3})\s+\S/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !lines[i].trimStart().startsWith("> ")
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length > 0) {
      elements.push(
        <p key={key++} className="my-1.5 leading-relaxed">
          {renderInline(paraLines.join(" "), variant)}
        </p>
      );
    }
    // Unconditional forward-progress guard: never allow any malformed line to loop infinitely
    if (i === startI) {
      i++;
    }
  }

  return <div className="space-y-0.5 text-xs">{elements}</div>;
}
