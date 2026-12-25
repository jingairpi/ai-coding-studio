import { clearStaffCookie } from "@/lib/auth";

export async function POST() {
  await clearStaffCookie();
  return Response.json({ ok: true });
}
