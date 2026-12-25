import { requireStaff } from "@/lib/auth";
import { getBrandConfig, updateBrandConfig } from "@/lib/branding";

export async function GET() {
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const brand = await getBrandConfig();
  return Response.json({ brand });
}

export async function PUT(req: Request) {
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;

  try {
    const body = await req.json();
    const brand = await updateBrandConfig(body);
    return Response.json({ brand });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to update branding configuration" },
      { status: 400 }
    );
  }
}
