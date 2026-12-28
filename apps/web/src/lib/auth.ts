import crypto from "node:crypto";
import { cookies } from "next/headers";
import type { UserRole } from "@ais/shared";
import { prisma } from "./prisma.ts";

export const STAFF_COOKIE_NAME = "ais_staff_session";
export const CANDIDATE_COOKIE_NAME = "ais_candidate_session";

const DEV_SESSION_SECRET = "dev-session-secret-change-in-production-32bytes";
const STAFF_TTL_SEC = 60 * 60 * 12; // 12 hours
const CANDIDATE_TTL_SEC = 60 * 60 * 72; // 72 hours (supports opening invite links in advance)

function getSessionSecret(): string {
  const raw = process.env.SESSION_SECRET;
  const isStrictProd =
    process.env.NODE_ENV === "production" &&
    process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK !== "true";
  if (
    isStrictProd &&
    (!raw || raw === DEV_SESSION_SECRET || raw.length < 24 || /^CHANGE_ME/i.test(raw))
  ) {
    throw new Error(
      "SESSION_SECRET must be set to a strong non-placeholder random secret (24+ chars) in production."
    );
  }
  return raw || DEV_SESSION_SECRET;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function signPayload(payloadObj: Record<string, unknown>): string {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payloadB64)
    .digest("base64url");
  return `${payloadB64}.${sig}`;
}

function verifySignedToken<T extends { exp: number }>(token: string | undefined): T | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payloadB64)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as T;
    if (typeof parsed.exp !== "number" || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface StaffSession {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
}

export interface CandidateCookiePayload {
  sessionId: string;
  nonce: string;
  exp: number;
}

function passwordFingerprint(passwordHash: string): string {
  return crypto.createHash("sha256").update(passwordHash).digest("hex").slice(0, 16);
}

export async function setStaffCookie(user: {
  id: string;
  role: UserRole;
  passwordHash: string;
}): Promise<void> {
  const token = signPayload({
    userId: user.id,
    role: user.role,
    pwh: passwordFingerprint(user.passwordHash),
    exp: Date.now() + STAFF_TTL_SEC * 1000,
  });
  const jar = await cookies();
  jar.set(STAFF_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: STAFF_TTL_SEC,
    secure: process.env.NODE_ENV === "production",
  });
}

export async function clearStaffCookie(): Promise<void> {
  const jar = await cookies();
  jar.delete(STAFF_COOKIE_NAME);
}

export async function getStaffSession(): Promise<StaffSession | null> {
  const jar = await cookies();
  const token = jar.get(STAFF_COOKIE_NAME)?.value;
  const payload = verifySignedToken<{
    userId: string;
    role: UserRole;
    pwh?: string;
    exp: number;
  }>(token);
  if (!payload) return null;

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, email: true, name: true, role: true, passwordHash: true },
  });
  if (!user) return null;
  if (!payload.pwh || payload.pwh !== passwordFingerprint(user.passwordHash)) {
    return null;
  }
  return {
    userId: user.id,
    email: user.email,
    name: user.name,
    role: user.role as UserRole,
  };
}

export async function requireStaff(
  allowedRoles?: ReadonlyArray<UserRole>
): Promise<{ staff: StaffSession } | { error: Response }> {
  const staff = await getStaffSession();
  if (!staff) {
    return {
      error: Response.json({ error: "Authentication required" }, { status: 401 }),
    };
  }
  if (allowedRoles && !allowedRoles.includes(staff.role)) {
    return {
      error: Response.json({ error: "Insufficient permissions" }, { status: 403 }),
    };
  }
  return { staff };
}

export async function setCandidateCookie(sessionId: string, nonce: string): Promise<void> {
  const token = signPayload({
    sessionId,
    nonce,
    exp: Date.now() + CANDIDATE_TTL_SEC * 1000,
  });
  const jar = await cookies();
  jar.set(CANDIDATE_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: CANDIDATE_TTL_SEC,
    secure: process.env.NODE_ENV === "production",
  });
}

export async function getCandidateCookie(): Promise<CandidateCookiePayload | null> {
  const jar = await cookies();
  const token = jar.get(CANDIDATE_COOKIE_NAME)?.value;
  return verifySignedToken<CandidateCookiePayload>(token);
}
