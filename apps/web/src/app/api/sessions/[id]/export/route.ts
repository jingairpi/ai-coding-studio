import { requireStaff } from "@/lib/auth";
import { buildSessionExportPacket, formatPacketAsMarkdown } from "@/lib/export";
import { ensureDbReady } from "@/lib/prisma";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  const packet = await buildSessionExportPacket(id);
  if (!packet) return Response.json({ error: "Session not found" }, { status: 404 });

  const url = new URL(req.url);
  const format = url.searchParams.get("format") || "json";

  if (format === "md") {
    const md = formatPacketAsMarkdown(packet);
    return new Response(md, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="interview-${id}.md"`,
      },
    });
  }

  return new Response(JSON.stringify(packet, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="interview-${id}.json"`,
    },
  });
}
