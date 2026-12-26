import { z } from "zod";
import { setStaffCookie, verifyPassword } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";
import type { UserRole } from "@ais/shared";

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function POST(req: Request) {
  await ensureDbReady();
  try {
    const body = LoginSchema.parse(await req.json());
    const user = await prisma.user.findUnique({
      where: { email: body.email.trim().toLowerCase() },
    });
    if (!user || !verifyPassword(body.password, user.passwordHash)) {
      return Response.json({ error: "Invalid email or password" }, { status: 401 });
    }
    await setStaffCookie({
      id: user.id,
      role: user.role as UserRole,
      passwordHash: user.passwordHash,
    });
    return Response.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Invalid login payload" },
      { status: 400 }
    );
  }
}
