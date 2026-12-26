"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ShieldCheck, ArrowRight, AlertCircle } from "lucide-react";
import { BrandMark, useBrand } from "@/components/BrandProvider";

export function LoginForm({ showDevQuickFill }: { showDevQuickFill: boolean }) {
  const router = useRouter();
  const { brand } = useBrand();
  const [email, setEmail] = useState(showDevQuickFill ? "interviewer@studio.local" : "");
  const [password, setPassword] = useState(showDevQuickFill ? "interviewer123!" : "");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Sign in failed");
        return;
      }
      if (data.user?.role === "ADMIN") {
        router.push("/admin");
      } else {
        router.push("/interviewer");
      }
      router.refresh();
    } catch {
      setError("Network error while signing in");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className="min-h-screen flex items-center justify-center p-6"
      style={{ backgroundColor: brand.ideSurfaceColor }}
    >
      <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden">
        <div className="px-8 pt-8 pb-6 border-b border-slate-100 bg-slate-50/70">
          <div className="flex items-center gap-3 mb-2">
            <BrandMark size="lg" />
            <div>
              <h1
                data-testid="login-brand-name"
                className="text-lg font-semibold text-slate-900 leading-tight"
              >
                {brand.appName}
              </h1>
              <p className="text-xs text-slate-500">{brand.tagline}</p>
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-8 space-y-5">
          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700"
            >
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div>
            <label htmlFor="email" className="block text-sm font-medium text-slate-700 mb-1.5">
              Staff Email
            </label>
            <input
              id="email"
              data-testid="login-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:ring-2"
            />
          </div>

          <div>
            <label htmlFor="password" className="block text-sm font-medium text-slate-700 mb-1.5">
              Password
            </label>
            <input
              id="password"
              data-testid="login-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:ring-2"
            />
          </div>

          <button
            type="submit"
            data-testid="login-submit"
            disabled={loading}
            style={{ backgroundColor: brand.primaryColor }}
            className="w-full flex items-center justify-center gap-2 rounded-lg hover:opacity-95 disabled:opacity-50 text-white font-medium py-2.5 px-4 text-sm transition cursor-pointer"
          >
            {loading ? "Signing in..." : "Sign in to Studio"}
            <ArrowRight className="h-4 w-4" />
          </button>

          {showDevQuickFill && (
            <div className="pt-4 border-t border-slate-100">
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500 mb-2">
                <ShieldCheck className="h-3.5 w-3.5" style={{ color: brand.primaryColor }} />
                Seeded Local Dev Accounts (Quick Fill)
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  data-testid="quickfill-admin"
                  onClick={() => {
                    setEmail("admin@studio.local");
                    setPassword("admin123!");
                  }}
                  className="text-left rounded-lg border border-slate-200 hover:bg-slate-50 px-3 py-2 text-xs transition cursor-pointer"
                >
                  <div className="font-semibold text-slate-800">Admin</div>
                  <div className="text-slate-500 truncate">admin@studio.local</div>
                </button>
                <button
                  type="button"
                  data-testid="quickfill-interviewer"
                  onClick={() => {
                    setEmail("interviewer@studio.local");
                    setPassword("interviewer123!");
                  }}
                  className="text-left rounded-lg border border-slate-200 hover:bg-slate-50 px-3 py-2 text-xs transition cursor-pointer"
                >
                  <div className="font-semibold text-slate-800">Interviewer</div>
                  <div className="text-slate-500 truncate">interviewer@studio.local</div>
                </button>
              </div>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
