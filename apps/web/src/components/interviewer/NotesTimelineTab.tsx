"use client";

import type { FormEvent } from "react";
import { MessageSquarePlus } from "lucide-react";
import type { SessionDetail } from "./types";

interface NotesTimelineTabProps {
  session: SessionDetail;
  noteDim: string;
  noteText: string;
  onNoteDimChange: (val: string) => void;
  onNoteTextChange: (val: string) => void;
  onAddNote: (e: FormEvent) => void;
}

export function NotesTimelineTab({
  session,
  noteDim,
  noteText,
  onNoteDimChange,
  onNoteTextChange,
  onAddNote,
}: NotesTimelineTabProps) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      <div className="lg:col-span-5 bg-white rounded-xl border border-slate-200 p-5 space-y-4">
        <h2 className="font-semibold text-sm text-slate-900 flex items-center gap-1.5">
          <MessageSquarePlus className="h-4 w-4 text-indigo-600" />
          Private Interviewer Notes
        </h2>
        <form onSubmit={onAddNote} className="space-y-2.5">
          <select
            value={noteDim}
            onChange={(e) => onNoteDimChange(e.target.value)}
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs bg-white"
          >
            <option value="">General observation (no rubric tag)</option>
            {session.rubricSnapshot.map((d) => (
              <option key={d.key} value={d.key}>
                Tag: {d.name}
              </option>
            ))}
          </select>
          <textarea
            data-testid="interviewer-note-input"
            rows={3}
            value={noteText}
            onChange={(e) => onNoteTextChange(e.target.value)}
            placeholder="Record timestamped observation (never visible to candidate)..."
            className="w-full rounded-lg border border-slate-200 p-3 text-xs"
          />
          <button
            type="submit"
            data-testid="interviewer-note-submit"
            className="rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 text-xs font-medium cursor-pointer"
          >
            Add Timestamped Note
          </button>
        </form>

        <div className="space-y-2 pt-2" data-testid="interviewer-notes-list">
          {session.notes.map((n) => (
            <div
              key={n.id}
              className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs space-y-1"
            >
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span className="font-semibold text-slate-700">{n.author.name}</span>
                <span className="font-mono">+{n.elapsedSec}s</span>
              </div>
              {n.rubricDimensionKey && (
                <span className="inline-block px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-medium">
                  #{n.rubricDimensionKey}
                </span>
              )}
              <p className="text-slate-800">{n.content}</p>
            </div>
          ))}
        </div>
      </div>

      <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 p-5 space-y-3">
        <h2 className="font-semibold text-sm text-slate-900">
          Full Session Audit Timeline ({session.timeline.length} events)
        </h2>
        <div className="max-h-[520px] overflow-y-auto divide-y divide-slate-100 text-xs">
          {[...session.timeline].reverse().map((evt) => (
            <div key={evt.id} className="py-2.5 flex items-start justify-between gap-3">
              <div>
                <span className="font-mono text-[11px] text-slate-400 mr-2">#{evt.seq}</span>
                <span
                  className={`font-semibold ${
                    evt.type === "INTEGRITY_SIGNAL" || evt.type === "AI_ERROR"
                      ? "text-amber-700"
                      : "text-slate-800"
                  }`}
                >
                  {evt.type}
                </span>
                <span className="ml-2 text-[11px] text-slate-500">({evt.actorRole})</span>
                <div className="text-[11px] font-mono text-slate-500 mt-0.5 break-all">
                  {JSON.stringify(evt.payload)}
                </div>
              </div>
              <span className="text-[11px] text-slate-400 whitespace-nowrap">
                {new Date(evt.createdAt).toLocaleTimeString()}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
