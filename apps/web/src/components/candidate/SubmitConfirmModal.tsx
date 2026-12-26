"use client";

import { ShieldCheck } from "lucide-react";
import type { BrandConfig } from "@ais/shared";
import { formatClock, type CandidateRun } from "./types";

interface SubmitConfirmModalProps {
  brand: BrandConfig;
  remainingSec: number;
  saveState: "saved" | "saving" | "dirty" | "error";
  latestRun: CandidateRun | null;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function SubmitConfirmModal({
  brand,
  remainingSec,
  saveState,
  latestRun,
  submitting,
  onCancel,
  onConfirm,
}: SubmitConfirmModalProps) {
  return (
    <div
      data-testid="submit-confirm-modal"
      className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="max-w-md w-full bg-slate-900 border border-slate-700 rounded-2xl p-6 space-y-4 shadow-2xl">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-5 w-5 text-indigo-400 shrink-0" />
          <h2 className="text-base font-semibold text-white">Submit Interview?</h2>
        </div>
        <p className="text-xs text-slate-300 leading-relaxed">
          Submitting freezes your workspace and triggers automated evaluation against visible and
          hidden tests. You will not be able to edit files afterward unless the interviewer resumes
          the session.
        </p>
        <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 space-y-1.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-slate-400">Time Remaining</span>
            <span className="font-mono text-slate-100">{formatClock(remainingSec)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">Workspace Save State</span>
            <span className="font-mono text-emerald-400">
              {saveState === "saved"
                ? "All changes saved"
                : "Pending changes will flush before submit"}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">Latest Visible Tests</span>
            <span
              className={`font-mono ${
                latestRun?.status === "PASSED" ? "text-emerald-400" : "text-amber-300"
              }`}
            >
              {latestRun
                ? `${latestRun.status} (${latestRun.passedCount}/${latestRun.totalCount})`
                : "Not run yet"}
            </span>
          </div>
        </div>
        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="cancel-submit-btn"
            disabled={submitting}
            onClick={onCancel}
            className="rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 px-3.5 py-2 text-xs font-medium cursor-pointer"
          >
            Keep Editing
          </button>
          <button
            type="button"
            data-testid="confirm-submit-btn"
            disabled={submitting}
            onClick={onConfirm}
            style={{ backgroundColor: brand.primaryColor }}
            className="rounded-lg hover:opacity-95 disabled:opacity-50 text-white px-4 py-2 text-xs font-medium cursor-pointer"
          >
            {submitting ? "Submitting..." : "Confirm & Submit"}
          </button>
        </div>
      </div>
    </div>
  );
}
