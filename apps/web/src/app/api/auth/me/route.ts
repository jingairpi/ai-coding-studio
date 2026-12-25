import { getStaffSession } from "@/lib/auth";

export async function GET() {
  const staff = await getStaffSession();
  if (!staff) {
    return Response.json({ user: null }, { status: 401 });
  }
  return Response.json({ user: staff });
}
