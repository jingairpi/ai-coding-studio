#!/usr/bin/env node
/**
 * Idempotent production/container database bootstrapper (zero tsx dependency).
 * Runs safely after `prisma db push` or `prisma migrate deploy` to ensure:
 *  - BrandConfig default row exists
 *  - Initial Admin account exists (from BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD)
 *  - Built-in Mock AI model profile exists for zero-cost verification
 */
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

async function main() {
  const prisma = new PrismaClient();
  try {
    await prisma.brandConfig.upsert({
      where: { id: "default" },
      update: {},
      create: { id: "default" },
    });

    const userCount = await prisma.user.count();
    if (userCount === 0) {
      const adminEmail = (process.env.BOOTSTRAP_ADMIN_EMAIL || "").trim().toLowerCase();
      const adminPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD || "";
      if (!adminEmail || adminPassword.length < 8 || /^CHANGE_ME/i.test(adminPassword)) {
        console.error(
          "No users exist yet. Set BOOTSTRAP_ADMIN_EMAIL and a non-placeholder BOOTSTRAP_ADMIN_PASSWORD (min 8 chars) to bootstrap the initial Admin account."
        );
        process.exit(1);
      }
      await prisma.user.create({
        data: {
          email: adminEmail,
          name: process.env.BOOTSTRAP_ADMIN_NAME || "Platform Admin",
          role: "ADMIN",
          passwordHash: hashPassword(adminPassword),
        },
      });
      console.log(`Bootstrapped initial ADMIN account: ${adminEmail}`);
    } else {
      console.log(`Skipping initial admin bootstrap (${userCount} user account(s) already exist).`);
    }

    const modelCount = await prisma.modelProfile.count();
    if (modelCount === 0) {
      await prisma.modelProfile.create({
        data: {
          name: "Built-in Deterministic Mock",
          provider: "MOCK",
          modelId: "mock-deterministic",
          roleScope: "BOTH",
          temperature: 0,
          maxOutputTokens: 2048,
          enabled: true,
        },
      });
      console.log("Bootstrapped built-in deterministic MOCK model profile.");
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Bootstrap failed:", err);
  process.exit(1);
});
