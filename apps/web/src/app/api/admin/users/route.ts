import { z } from "zod";
import { UserRoleSchema } from "@ais/shared";
import { hashPassword, requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";

const CreateUserSchema = z.object({
  email: z.string().email().max(200),
  name: z.string().min(1).max(120),
  role: UserRoleSchema,
  password: z.string().min(8).max(128),
});

export async function GET() {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;

  const users = await prisma.user.findMany({
    orderBy: [{ role: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      createdAt: true,
      _count: {
        select: {
          conductedSessions: true,
          problems: true,
        },
      },
    },
  });

  return Response.json({
    users: users.map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      conductedSessionsCount: u._count.conductedSessions,
      authoredProblemsCount: u._count.problems,
      createdAt: u.createdAt.toISOString(),
    })),
  });
}

export async function POST(req: Request) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;

  try {
    const body = CreateUserSchema.parse(await req.json());
    const email = body.email.trim().toLowerCase();
    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      return Response.json(
        { error: `A team account with email "${email}" already exists.` },
        { status: 409 }
      );
    }

    const created = await prisma.user.create({
      data: {
        email,
        name: body.name.trim(),
        role: body.role,
        passwordHash: hashPassword(body.password),
      },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
      },
    });

    return Response.json(
      {
        user: {
          ...created,
          conductedSessionsCount: 0,
          authoredProblemsCount: 0,
          createdAt: created.createdAt.toISOString(),
        },
      },
      { status: 201 }
    );
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to create team account" },
      { status: 400 }
    );
  }
}
