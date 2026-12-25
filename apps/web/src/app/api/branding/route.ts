import { getBrandConfig } from "@/lib/branding";

export async function GET() {
  const brand = await getBrandConfig();
  return Response.json({ brand });
}
