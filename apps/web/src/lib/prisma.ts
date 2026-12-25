import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  __aisPrisma?: PrismaClient;
  __aisPrismaWalInit?: Promise<void>;
};

export const prisma =
  globalForPrisma.__aisPrisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (!globalForPrisma.__aisPrisma) {
  globalForPrisma.__aisPrisma = prisma;
}

/**
 * Enables SQLite WAL mode and busy_timeout for concurrent writes (Stage 3 DV-02).
 * Safely no-ops when DATABASE_URL points to PostgreSQL.
 */
export async function ensureDbReady(): Promise<void> {
  const url = process.env.DATABASE_URL || "file:./dev.db";
  if (!url.startsWith("file:")) return;
  if (!globalForPrisma.__aisPrismaWalInit) {
    globalForPrisma.__aisPrismaWalInit = (async () => {
      try {
        await prisma.$queryRawUnsafe("PRAGMA journal_mode = WAL;");
        await prisma.$queryRawUnsafe("PRAGMA busy_timeout = 5000;");
      } catch {
        // Ignore if database is not yet initialized
      }
    })();
  }
  await globalForPrisma.__aisPrismaWalInit;
}
