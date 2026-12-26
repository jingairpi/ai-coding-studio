"use client";

import { CheckCircle2 } from "lucide-react";
import type { BrandConfig } from "@ais/shared";
import type { CandidateSessionDTO } from "./types";

interface CandidateCompletedViewProps {
  brand: BrandConfig;
  session: CandidateSessionDTO;
}

export function CandidateCompletedView({ brand, session }: CandidateCompletedViewProps) {
  return (
    <div
      className="min-h-screen text-slate-100 flex items-center justify-center p-6"
      style={{ backgroundColor: brand.ideSurfaceColor }}
    >
      <div
        data-testid="candidate-submitted-view"
        className="max-w-lg w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center space-y-4"
      >
        <CheckCircle2 className="h-12 w-12 text-emerald-400 mx-auto" />
        <h1 className="text-2xl font-semibold text-white">
          {session.endedByInterviewer ? "Interview Ended by Interviewer" : "Interview Submitted"}
        </h1>
        <p className="text-sm text-slate-400">
          Thank you, {session.candidateName}. Your workspace, test runs, and AI collaboration
          transcript have been securely recorded for evaluation.
        </p>
        <div className="inline-flex items-center gap-2 rounded-lg bg-slate-950 border border-slate-800 px-3 py-1.5 text-xs text-slate-300 font-mono">
          Status: {session.status}
        </div>
      </div>
    </div>
  );
}
