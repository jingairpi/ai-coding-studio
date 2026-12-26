"use client";

import type { FormEvent } from "react";
import { Bot, Compass, Loader2, Send, Sparkles } from "lucide-react";
import type { BrandConfig } from "@ais/shared";
import {
  parseCodeBlocks,
  type CandidateChatMsg,
  type CandidateFile,
  type CandidateSessionDTO,
} from "./types";

function renderTextWithFileLinks(
  text: string,
  knownPaths: string[],
  onOpenFile: (path: string) => void
) {
  if (knownPaths.length === 0) return text;
  const escaped = knownPaths
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(\`?(?:${escaped.join("|")})\`?)`, "g");
  const segments = text.split(re);
  return segments.map((seg, i) => {
    const bare = seg.replace(/^`|`$/g, "");
    if (knownPaths.includes(bare)) {
      return (
        <button
          key={i}
          type="button"
          onClick={() => onOpenFile(bare)}
          className="inline font-mono text-indigo-300 hover:text-indigo-200 underline decoration-indigo-400/50 cursor-pointer"
        >
          {bare}
        </button>
      );
    }
    return <span key={i}>{seg}</span>;
  });
}

interface AiAssistantPaneProps {
  brand: BrandConfig;
  rightWidth: number;
  aiBudget: CandidateSessionDTO["aiBudget"];
  messages: CandidateChatMsg[];
  activeFile: CandidateFile | null;
  knownFilePaths: string[];
  compactedBanner: boolean;
  streamingText: string | null;
  chatError: string | null;
  includeLastError: boolean;
  planMode: boolean;
  chatInput: string;
  chatSending: boolean;
  pendingChatRecovery: boolean;
  onSelectFile: (path: string) => void;
  onApplyCodeBlock: (messageId: string, code: string) => void;
  onIncludeLastErrorChange: (checked: boolean) => void;
  onTogglePlanMode: () => void;
  onChatInputChange: (val: string) => void;
  onSendChat: (e: FormEvent) => void;
}

export function AiAssistantPane({
  brand,
  rightWidth,
  aiBudget,
  messages,
  activeFile,
  knownFilePaths,
  compactedBanner,
  streamingText,
  chatError,
  includeLastError,
  planMode,
  chatInput,
  chatSending,
  pendingChatRecovery,
  onSelectFile,
  onApplyCodeBlock,
  onIncludeLastErrorChange,
  onTogglePlanMode,
  onChatInputChange,
  onSendChat,
}: AiAssistantPaneProps) {
  return (
    <aside
      style={{ width: `${rightWidth}px` }}
      className="shrink-0 border-l border-slate-800 bg-slate-900/80 flex flex-col min-h-0"
    >
      <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-indigo-400" />
          <div>
            <div className="text-xs font-semibold text-white">AI Coding Assistant</div>
            <div className="text-[11px] text-slate-400">{aiBudget.modelDisplayName}</div>
          </div>
        </div>
        <div
          data-testid="ai-budget-badge"
          className="text-[11px] font-mono bg-slate-800 text-slate-300 px-2 py-1 rounded tabular-nums"
        >
          {aiBudget.turnsRemaining}/{aiBudget.maxTurns} turns
        </div>
      </div>

      {compactedBanner && (
        <div className="px-3 py-1.5 bg-sky-500/15 border-b border-sky-500/30 text-[11px] text-sky-200">
          Earlier conversation history was automatically compacted to stay within context budget.
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-3 space-y-3" data-testid="ai-chat-feed">
        {messages.length === 0 && streamingText === null && (
          <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs text-slate-400 space-y-1.5">
            <div className="font-medium text-slate-200">Collaborate with AI</div>
            <p>
              AI sees your visible file tree and active file (
              <code className="text-indigo-300">{activeFile?.path || "none"}</code>). Toggle{" "}
              <strong className="text-slate-200">Plan Mode</strong> to outline architecture before
              editing code.
            </p>
          </div>
        )}

        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`rounded-xl p-3 text-xs leading-relaxed ${
              msg.role === "USER"
                ? "bg-indigo-600/20 border border-indigo-500/30 text-indigo-50 ml-4"
                : "bg-slate-950 border border-slate-800 text-slate-200 mr-2"
            }`}
          >
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">
              <span className="flex items-center gap-1.5">
                {msg.role === "USER" ? "You" : "AI Assistant"}
                {msg.planMode && (
                  <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 normal-case">
                    Plan
                  </span>
                )}
              </span>
              {msg.appliedCount > 0 && (
                <span className="text-emerald-400">Applied ×{msg.appliedCount}</span>
              )}
            </div>

            {msg.role === "USER" ? (
              <div className="whitespace-pre-wrap">{msg.content}</div>
            ) : (
              <div className="space-y-2">
                {parseCodeBlocks(msg.content).map((part, idx) =>
                  part.type === "text" ? (
                    <div key={idx} className="whitespace-pre-wrap">
                      {renderTextWithFileLinks(part.text.trim(), knownFilePaths, onSelectFile)}
                    </div>
                  ) : (
                    <div
                      key={idx}
                      className="rounded-lg overflow-hidden border border-slate-700 bg-slate-900"
                    >
                      <div className="px-2.5 py-1.5 bg-slate-800/90 flex items-center justify-between text-[11px]">
                        <span className="font-mono text-slate-400">{part.lang || "code"}</span>
                        <button
                          type="button"
                          data-testid={`apply-code-btn-${msg.id}-${idx}`}
                          onClick={() => onApplyCodeBlock(msg.id, part.text)}
                          style={{ backgroundColor: brand.primaryColor }}
                          className="inline-flex items-center gap-1 rounded hover:opacity-95 text-white px-2 py-0.5 font-medium transition cursor-pointer"
                        >
                          <Sparkles className="h-3 w-3" />
                          Apply to {activeFile && !activeFile.readOnly ? activeFile.path : "File"}
                        </button>
                      </div>
                      <pre className="p-2.5 overflow-x-auto font-mono text-[11px] text-slate-100 max-h-60">
                        {part.text}
                      </pre>
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        ))}

        {streamingText !== null && (
          <div
            data-testid="ai-streaming-bubble"
            className="rounded-xl p-3 text-xs leading-relaxed bg-slate-950 border border-indigo-500/40 text-slate-200 mr-2"
          >
            <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-indigo-300 mb-1.5">
              <Loader2 className="h-3 w-3 animate-spin" /> AI Streaming...
            </div>
            <div className="whitespace-pre-wrap">{streamingText || "Thinking..."}</div>
          </div>
        )}
      </div>

      <form onSubmit={onSendChat} className="p-3 border-t border-slate-800 bg-slate-900 space-y-2">
        {chatError && (
          <div
            data-testid="ai-chat-error"
            className="text-[11px] text-amber-200 bg-amber-950/60 border border-amber-800 rounded p-2"
          >
            {chatError}
          </div>
        )}
        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
          <label className="flex items-center gap-1.5 cursor-pointer truncate">
            <input
              type="checkbox"
              checked={includeLastError}
              onChange={(e) => onIncludeLastErrorChange(e.target.checked)}
              className="rounded border-slate-600 bg-slate-800"
            />
            <span className="truncate">File ({activeFile?.path || "none"}) + tests</span>
          </label>

          <button
            type="button"
            data-testid="plan-mode-toggle"
            onClick={onTogglePlanMode}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium transition cursor-pointer shrink-0 ${
              planMode
                ? "bg-sky-500/20 border-sky-400 text-sky-200"
                : "bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-200"
            }`}
          >
            <Compass className="h-3 w-3" />
            {planMode ? "Plan Mode: ON" : "Plan Mode"}
          </button>
        </div>
        <div className="flex gap-2">
          <input
            data-testid="ai-chat-input"
            value={chatInput}
            onChange={(e) => onChatInputChange(e.target.value)}
            disabled={chatSending || pendingChatRecovery || aiBudget.turnsRemaining <= 0}
            placeholder={
              pendingChatRecovery
                ? "Reconnecting to in-progress AI response..."
                : planMode
                  ? "Ask AI to outline a plan before editing code..."
                  : "Ask AI to help debug or design..."
            }
            className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="submit"
            data-testid="ai-chat-send"
            disabled={
              chatSending ||
              pendingChatRecovery ||
              !chatInput.trim() ||
              aiBudget.turnsRemaining <= 0
            }
            style={{ backgroundColor: brand.primaryColor }}
            className="rounded-lg hover:opacity-95 disabled:opacity-40 text-white px-3 py-2 transition cursor-pointer"
          >
            {chatSending || pendingChatRecovery ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
          </button>
        </div>
      </form>
    </aside>
  );
}
