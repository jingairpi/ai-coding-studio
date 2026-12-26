"use client";

import { useCallback, useEffect, useState } from "react";
import { KeyRound, Shield, Trash2, UserPlus, Users } from "lucide-react";

interface StaffUserItem {
  id: string;
  email: string;
  name: string;
  role: "ADMIN" | "INTERVIEWER";
  conductedSessionsCount: number;
  authoredProblemsCount: number;
  createdAt: string;
}

export function AdminUsersView({ currentUserId }: { currentUserId: string }) {
  const [users, setUsers] = useState<StaffUserItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"INTERVIEWER" | "ADMIN">("INTERVIEWER");
  const [password, setPassword] = useState("");
  const [creating, setCreating] = useState(false);

  const [resetUserId, setResetUserId] = useState<string | null>(null);
  const [resetPasswordVal, setResetPasswordVal] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const fetchUsers = useCallback(async () => {
    const res = await fetch("/api/admin/users");
    if (res.ok) {
      const data = await res.json();
      setUsers(data.users ?? []);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void fetchUsers();
  }, [fetchUsers]);

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setCreating(true);
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, role, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedback({ kind: "err", text: data.error || "Failed to create team account" });
        return;
      }
      setName("");
      setEmail("");
      setPassword("");
      setRole("INTERVIEWER");
      setFeedback({ kind: "ok", text: `Created ${data.user.role} account for ${data.user.email}.` });
      await fetchUsers();
    } finally {
      setCreating(false);
    }
  }

  async function handleToggleRole(u: StaffUserItem) {
    setFeedback(null);
    const nextRole = u.role === "ADMIN" ? "INTERVIEWER" : "ADMIN";
    const res = await fetch(`/api/admin/users/${u.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: nextRole }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setFeedback({ kind: "err", text: data.error || "Failed to update role" });
      return;
    }
    setFeedback({ kind: "ok", text: `Updated ${u.email} to ${nextRole}.` });
    await fetchUsers();
  }

  async function handleResetPassword(u: StaffUserItem) {
    setFeedback(null);
    if (resetPasswordVal.length < 8) {
      setFeedback({ kind: "err", text: "New password must be at least 8 characters." });
      return;
    }
    const res = await fetch(`/api/admin/users/${u.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: resetPasswordVal }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setFeedback({ kind: "err", text: data.error || "Failed to reset password" });
      return;
    }
    setResetUserId(null);
    setResetPasswordVal("");
    setFeedback({
      kind: "ok",
      text: `Password updated for ${u.email}; existing active sessions were revoked.`,
    });
  }

  async function handleDeleteUser(u: StaffUserItem) {
    setFeedback(null);
    const res = await fetch(`/api/admin/users/${u.id}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    setConfirmDeleteId(null);
    if (!res.ok) {
      setFeedback({ kind: "err", text: data.error || "Failed to delete user" });
      return;
    }
    setFeedback({ kind: "ok", text: `Removed team account ${u.email}.` });
    await fetchUsers();
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900 flex items-center gap-2">
          <Users className="h-5 w-5 text-indigo-600" />
          Team &amp; Interviewer Accounts
        </h1>
        <p className="text-xs text-slate-500 mt-1">
          Manage multiple interviewers and administrators. Each interviewer runs isolated concurrent interview sessions with strict object-level privacy.
        </p>
      </div>

      {feedback && (
        <div
          data-testid="users-feedback"
          className={`rounded-lg px-4 py-2.5 text-xs font-medium border ${
            feedback.kind === "ok"
              ? "bg-emerald-50 border-emerald-200 text-emerald-800"
              : "bg-rose-50 border-rose-200 text-rose-800"
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <form
          onSubmit={handleCreateUser}
          className="lg:col-span-4 bg-white rounded-xl border border-slate-200 p-5 space-y-3 h-fit"
        >
          <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
            <UserPlus className="h-4 w-4 text-indigo-600" />
            Add Team Member
          </h2>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Full Name</label>
            <input
              required
              data-testid="user-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Alex Rivera"
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Work Email</label>
            <input
              required
              type="email"
              data-testid="user-email-input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="alex@company.dev"
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Role</label>
            <select
              data-testid="user-role-select"
              value={role}
              onChange={(e) => setRole(e.target.value as "INTERVIEWER" | "ADMIN")}
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
            >
              <option value="INTERVIEWER">INTERVIEWER</option>
              <option value="ADMIN">ADMIN</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Initial Password (min 8 chars)
            </label>
            <input
              required
              minLength={8}
              type="password"
              data-testid="user-password-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="StrongPassword123!"
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
            />
          </div>
          <button
            type="submit"
            disabled={creating}
            data-testid="create-user-submit"
            className="w-full rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white py-2 text-xs font-medium cursor-pointer"
          >
            {creating ? "Creating..." : "Create Account"}
          </button>
        </form>

        <div className="lg:col-span-8 bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">
              Active Organization Accounts ({users.length})
            </h2>
          </div>
          {loading ? (
            <div className="p-8 text-center text-xs text-slate-500">Loading accounts...</div>
          ) : (
            <div data-testid="users-list" className="divide-y divide-slate-100">
              {users.map((u) => (
                <div key={u.id} className="px-5 py-3.5 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold text-slate-900 flex items-center gap-2">
                        {u.name}
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                            u.role === "ADMIN"
                              ? "bg-indigo-50 text-indigo-700 border border-indigo-200"
                              : "bg-slate-100 text-slate-700 border border-slate-200"
                          }`}
                        >
                          {u.role}
                        </span>
                        {u.id === currentUserId && (
                          <span className="text-[10px] text-emerald-700 font-medium">(You)</span>
                        )}
                      </div>
                      <div className="text-slate-500 mt-0.5">
                        {u.email} • {u.conductedSessionsCount} session(s) conducted
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleToggleRole(u)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        <Shield className="h-3 w-3" />
                        Make {u.role === "ADMIN" ? "Interviewer" : "Admin"}
                      </button>
                      <button
                        type="button"
                        data-testid={`reset-password-btn-${u.id}`}
                        onClick={() => {
                          setResetUserId((prev) => (prev === u.id ? null : u.id));
                          setResetPasswordVal("");
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        <KeyRound className="h-3 w-3" />
                        Reset Password
                      </button>
                      {u.id !== currentUserId &&
                        (confirmDeleteId === u.id ? (
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleDeleteUser(u)}
                              className="rounded-lg bg-rose-600 hover:bg-rose-700 text-white px-2.5 py-1 text-[11px] font-medium cursor-pointer"
                            >
                              Confirm Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-600 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(u.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        ))}
                    </div>
                  </div>

                  {resetUserId === u.id && (
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        type="password"
                        minLength={8}
                        value={resetPasswordVal}
                        onChange={(e) => setResetPasswordVal(e.target.value)}
                        placeholder="New password (min 8 chars)..."
                        className="flex-1 rounded-lg border border-slate-300 px-2.5 py-1 text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => void handleResetPassword(u)}
                        className="rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1 text-[11px] font-medium cursor-pointer"
                      >
                        Save Password
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setResetUserId(null);
                          setResetPasswordVal("");
                        }}
                        className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] text-slate-600 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
