import { requireStaff } from "@/lib/auth";
import { loadStandardRubricTemplates } from "@/lib/problem-helpers";

export async function GET() {
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;

  try {
    const templates = await loadStandardRubricTemplates();
    return Response.json({ templates });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to load rubric templates" },
      { status: 500 }
    );
  }
}
