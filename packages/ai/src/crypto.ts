import crypto from "node:crypto";

const DEV_FALLBACK_KEY = "dev-encryption-key-change-in-production-32bytes";

function getDerivedKey(): Buffer {
  const raw = process.env.APP_ENCRYPTION_KEY;
  const isStrictProd =
    process.env.NODE_ENV === "production" &&
    process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK !== "true";
  if (
    isStrictProd &&
    (!raw || raw === DEV_FALLBACK_KEY || raw.length < 24 || /^CHANGE_ME/i.test(raw))
  ) {
    throw new Error(
      "APP_ENCRYPTION_KEY must be set to a strong non-placeholder random secret (24+ chars) in production."
    );
  }
  return crypto.createHash("sha256").update(raw || DEV_FALLBACK_KEY).digest();
}

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const key = getDerivedKey();
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${encrypted.toString("base64")}`;
}

export function decryptSecret(ciphertext: string): string {
  const parts = ciphertext.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted secret format");
  }
  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const data = Buffer.from(dataB64, "base64");
  const key = getDerivedKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}
