import { z } from "zod";
import { UserRoleSchema } from "@ais/shared";
import { hashPassword, requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";

const UpdateUserSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  role: UserRoleSchema.optional(),
  password: z.string().min(8).max(128).optional(),
});

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  try {
    const body = UpdateUserSchema.parse(await req.json());

    const result = await prisma.$transaction(async (tx) => {
      // Acquire deterministic row-level write lock on the singleton BrandConfig row so
      // concurrent admin role changes/deletions serialize strictly even on PostgreSQL Read Committed.
      await tx.brandConfig.upsert({
        where: { id: "default" },
        update: { updatedAt: new Date() },
        create: { id: "default" },
      });
      const target = await tx.user.findUnique({ where: { id } });
      if (!target) {
        return { kind: "NOT_FOUND" as const };
      }

      // Serialize last-admin check + mutation inside a single transaction
      if (target.role === "ADMIN" && body.role && body.role !== "ADMIN") {
        const otherAdmins = await tx.user.count({
          where: { role: "ADMIN", id: { not: id } },
        });
        if (otherAdmins === 0) {
          return { kind: "LAST_ADMIN" as const };
        }
      }

      const updated = await tx.user.update({
        where: { id },
        data: {
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.role !== undefined ? { role: body.role } : {}),
          ...(body.password !== undefined ? { passwordHash: hashPassword(body.password) } : {}),
        },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          createdAt: true,
        },
      });
      return { kind: "OK" as const, updated };
    });

    if (result.kind === "NOT_FOUND") {
      return Response.json({ error: "User not found" }, { status: 404 });
    }
    if (result.kind === "LAST_ADMIN") {
      return Response.json(
        { error: "Cannot demote the last remaining administrator." },
        { status: 409 }
      );
    }

    return Response.json({
      user: {
        ...result.updated,
        createdAt: result.updated.createdAt.toISOString(),
      },
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to update user" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  if (id === auth.staff.userId) {
    return Response.json(
      { error: "You cannot delete your own active account." },
      { status: 409 }
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    // Serialize concurrent admin deletions/demotions via deterministic row lock
    await tx.brandConfig.upsert({
      where: { id: "default" },
      update: { updatedAt: new Date() },
      create: { id: "default" },
    });
    const target = await tx.user.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            conductedSessions: true,
            notes: true,
            decisions: true,
            problems: true,
          },
        },
      },
    });
    if (!target) {
      return { kind: "NOT_FOUND" as const };
    }

    if (target.role === "ADMIN") {
      const otherAdmins = await tx.user.count({
        where: { role: "ADMIN", id: { not: id } },
      });
      if (otherAdmins === 0) {
        return { kind: "LAST_ADMIN" as const };
      }
    }

    const refs =
      target._count.conductedSessions +
      target._count.notes +
      target._count.decisions +
      target._count.problems;
    if (refs > 0) {
      return {
        kind: "HAS_AUDIT_RECORDS" as const,
        detail: `${target._count.conductedSessions} session(s), ${target._count.notes} note(s), ${target._count.decisions} decision(s), ${target._count.problems} problem(s)`,
      };
    }

    await tx.user.delete({ where: { id } });
    return { kind: "DELETED" as const };
  });

  if (result.kind === "NOT_FOUND") {
    return Response.json({ error: "User not found" }, { status: 404 });
  }
  if (result.kind === "LAST_ADMIN") {
    return Response.json(
      { error: "Cannot delete the last remaining administrator." },
      { status: 409 }
    );
  }
  if (result.kind === "HAS_AUDIT_RECORDS") {
    return Response.json(
      {
        error: `Cannot delete account referenced by existing hiring audit records (${result.detail}). Reset password or change role instead.`,
      },
      { status: 409 }
    );
  }

  return Response.json({ ok: true, deletedId: id });
}
