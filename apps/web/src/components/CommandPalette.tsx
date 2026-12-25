"use client";

import { useEffect, useMemo, useState } from "react";
import { Command, Search, X } from "lucide-react";

export interface PaletteAction {
  id: string;
  label: string;
  group: string;
  shortcut?: string;
  onSelect: () => void;
}

export function CommandPalette({
  actions,
  dark = false,
}: {
  actions: PaletteAction[];
  dark?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((prev) => !prev);
        setQuery("");
        setActiveIndex(0);
      } else if (e.key === "Escape" && open) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) => a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q)
    );
  }, [actions, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  function runSelected(action?: PaletteAction) {
    if (!action) return;
    setOpen(false);
    setQuery("");
    action.onSelect();
  }

  return (
    <>
      <button
        type="button"
        data-testid="command-palette-trigger"
        onClick={() => {
          setOpen(true);
          setQuery("");
        }}
        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
          dark
            ? "border-slate-700 bg-slate-800/80 text-slate-300 hover:bg-slate-700"
            : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
        }`}
      >
        <Command className="h-3 w-3" />
        <span>⌘K</span>
      </button>

      {open && (
        <div
          data-testid="command-palette-modal"
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-start justify-center pt-20 p-4"
          onClick={() => setOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden text-slate-900"
          >
            <div className="flex items-center gap-2 px-4 py-3 border-b border-slate-200">
              <Search className="h-4 w-4 text-slate-400" />
              <input
                autoFocus
                data-testid="command-palette-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setActiveIndex((i) => Math.min(filtered.length - 1, i + 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setActiveIndex((i) => Math.max(0, i - 1));
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    runSelected(filtered[activeIndex]);
                  }
                }}
                placeholder="Type a command or file name..."
                className="flex-1 text-sm focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-72 overflow-y-auto py-1.5">
              {filtered.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-slate-400">
                  No matching commands.
                </div>
              ) : (
                filtered.map((action, idx) => (
                  <button
                    key={action.id}
                    type="button"
                    data-testid={`palette-item-${action.id}`}
                    onClick={() => runSelected(action)}
                    className={`w-full px-4 py-2 text-left text-xs flex items-center justify-between transition cursor-pointer ${
                      idx === activeIndex
                        ? "bg-indigo-50 text-indigo-800 font-medium"
                        : "text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400 w-20">
                        {action.group}
                      </span>
                      <span>{action.label}</span>
                    </span>
                    {action.shortcut && (
                      <kbd className="rounded bg-slate-100 border border-slate-200 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                        {action.shortcut}
                      </kbd>
                    )}
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
