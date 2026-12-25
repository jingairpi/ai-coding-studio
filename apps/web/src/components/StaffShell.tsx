"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  BarChart3,
  BookOpen,
  Code2,
  Cpu,
  LogOut,
  Users,
} from "lucide-react";

interface StaffShellProps {
  user: {
    name: string;
    email: string;
    role: "ADMIN" | "INTERVIEWER";
  };
  children: React.ReactNode;
}

export function StaffShell({ user, children }: StaffShellProps) {
  const pathname = usePathname();
  const router = useRouter();

  const navItems = [
    { href: "/interviewer", label: "Interviewer Console", icon: Users, roles: ["ADMIN", "INTERVIEWER"] },
    { href: "/admin", label: "Admin Analytics", icon: BarChart3, roles: ["ADMIN"] },
    { href: "/admin/models", label: "AI Models", icon: Cpu, roles: ["ADMIN"] },
    { href: "/admin/problems", label: "Problems & Rubrics", icon: BookOpen, roles: ["ADMIN"] },
  ].filter((item) => item.roles.includes(user.role));

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-30 h-14 bg-white/95 backdrop-blur border-b border-slate-200 px-6 flex items-center justify-between">
        <div className="flex items-center gap-6">
          <Link href={user.role === "ADMIN" ? "/admin" : "/interviewer"} className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center">
              <Code2 className="h-4 w-4" />
            </div>
            <span className="font-semibold text-sm tracking-tight text-slate-900">
              AI Interview Studio
            </span>
          </Link>

          <nav className="flex items-center gap-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active =
                item.href === "/admin"
                  ? pathname === "/admin"
                  : pathname.startsWith(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                    active
                      ? "bg-indigo-50 text-indigo-700"
                      : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-3">
          <div className="text-right">
            <div className="text-xs font-medium text-slate-800">{user.name}</div>
            <div className="text-[11px] text-slate-500">{user.role}</div>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            data-testid="staff-logout"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign out
          </button>
        </div>
      </header>

      <main className="flex-1 w-full max-w-[1440px] mx-auto px-6 py-6">{children}</main>
    </div>
  );
}
