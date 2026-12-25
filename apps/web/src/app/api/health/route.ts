import { isK8sSandboxConfigured } from "@ais/sandbox";
import { ensureDbReady, prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/**
 * Health probe for Kubernetes:
 * - `GET /api/health?live=1` (livenessProbe): verifies process health without DB dependency
 *   so transient DB outages never trigger CrashLoopBackOff restarts.
 * - `GET /api/health` (readinessProbe): verifies DB connectivity AND initialized schema tables
 *   without leaking raw DB error strings or hostnames.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  if (url.searchParams.get("live") === "1") {
    return Response.json({
      status: "ok",
      timestamp: new Date().toISOString(),
    });
  }

  try {
    await ensureDbReady();
    await prisma.$queryRaw`SELECT 1`;
    await prisma.user.count();
    const configuredMode = process.env.SANDBOX_MODE || "auto";
    const resolvedHint =
      configuredMode === "k8s" || (configuredMode === "auto" && isK8sSandboxConfigured())
        ? "K8S_POD"
        : configuredMode;
    return Response.json({
      status: "ok",
      db: "ok",
      sandboxMode: resolvedHint,
      timestamp: new Date().toISOString(),
    });
  } catch {
    return Response.json(
      {
        status: "error",
        db: "unavailable",
      },
      { status: 503 }
    );
  }
}
