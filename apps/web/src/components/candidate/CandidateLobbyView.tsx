"use client";

import { ShieldCheck } from "lucide-react";
import type { BrandConfig } from "@ais/shared";
import { BrandMark } from "../BrandProvider";
import type { CandidateSessionDTO } from "./types";

interface CandidateLobbyViewProps {
  brand: BrandConfig;
  session: CandidateSessionDTO;
  consentChecked: boolean;
  starting: boolean;
  onConsentChange: (checked: boolean) => void;
  onStart: () => void;
}

export function CandidateLobbyView({
  brand,
  session,
  consentChecked,
  starting,
  onConsentChange,
  onStart,
}: CandidateLobbyViewProps) {
  return (
    <div
      className="min-h-screen text-slate-100 flex items-center justify-center p-6"
      style={{ backgroundColor: brand.ideSurfaceColor }}
    >
      <div className="max-w-xl w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 space-y-6 shadow-2xl">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <BrandMark size="sm" />
            <span className="text-xs font-semibold text-slate-200">{brand.appName}</span>
          </div>
          <span className="text-xs text-slate-400 font-mono">
            {session.problem.language.toUpperCase()} • {Math.round(session.durationSec / 60)} min
          </span>
        </div>

        <div>
          <h1 className="text-2xl font-semibold text-white">{session.problem.title}</h1>
          <p className="text-sm text-slate-400 mt-1">
            Welcome, <span className="text-slate-200 font-medium">{session.candidateName}</span>.
          </p>
        </div>

        <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-4 space-y-2.5 text-xs text-slate-300">
          <div className="font-semibold text-slate-200 flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            Environment &amp; Recording Notice
          </div>
          <ul className="space-y-1.5 list-disc list-inside text-slate-400">
            <li>
              You have access to a streaming AI assistant ({session.aiBudget.modelDisplayName}) with{" "}
              <strong className="text-slate-200">{session.aiBudget.maxTurns} turns</strong>, Plan
              Mode, and inline diff review (Keep / Undo).
            </li>
            <li>
              Code snapshots, test executions, AI prompts/replies, diff review choices, and basic
              window/paste activity are recorded for automated evaluation and interviewer review.
              Your code and prompts are sent to the configured AI model provider (
              {session.aiBudget.modelDisplayName}).
            </li>
            <li>
              Your workspace auto-saves continuously; reloading this tab resumes your session.
            </li>
          </ul>
        </div>

        <label className="flex items-start gap-3 cursor-pointer text-sm text-slate-300">
          <input
            type="checkbox"
            data-testid="consent-checkbox"
            checked={consentChecked}
            onChange={(e) => onConsentChange(e.target.checked)}
            className="mt-1 h-4 w-4 rounded border-slate-600 bg-slate-800"
          />
          <span>
            I understand the interview rules and consent to code snapshots, test outputs, basic
            window/paste events, and AI assistant interactions (processed by the configured model
            provider) being recorded for evaluation.
          </span>
        </label>

        <button
          type="button"
          data-testid="start-interview-btn"
          disabled={!consentChecked || starting}
          onClick={onStart}
          style={{ backgroundColor: brand.primaryColor }}
          className="w-full rounded-xl hover:opacity-95 disabled:opacity-40 text-white font-medium py-3 px-4 text-sm transition cursor-pointer"
        >
          {starting ? "Starting Workspace..." : "Start Interview & Timer"}
        </button>
      </div>
    </div>
  );
}
