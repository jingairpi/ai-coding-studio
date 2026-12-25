import {
  BrandConfigSchema,
  validateHexColor,
  validateLogoUrl,
  type BrandConfig,
} from "@ais/shared";
import { ensureDbReady, prisma } from "./prisma.ts";

export const DEFAULT_BRAND_CONFIG: BrandConfig = {
  appName: "AI Interview Studio",
  tagline: "Technical Assessment Platform",
  logoUrl: null,
  primaryColor: "#4f46e5",
  accentColor: "#059669",
  surfaceColor: "#f8fafc",
  ideSurfaceColor: "#0f172a",
};

export async function getBrandConfig(): Promise<BrandConfig> {
  await ensureDbReady();
  try {
    const row = await prisma.brandConfig.findUnique({ where: { id: "default" } });
    if (!row) return DEFAULT_BRAND_CONFIG;
    return {
      appName: row.appName,
      tagline: row.tagline,
      logoUrl: row.logoUrl,
      primaryColor: row.primaryColor,
      accentColor: row.accentColor,
      surfaceColor: row.surfaceColor,
      ideSurfaceColor: row.ideSurfaceColor,
    };
  } catch {
    return DEFAULT_BRAND_CONFIG;
  }
}

export async function updateBrandConfig(input: unknown): Promise<BrandConfig> {
  await ensureDbReady();
  const parsed = BrandConfigSchema.parse(input);
  const safeLogo = validateLogoUrl(parsed.logoUrl);
  const data = {
    appName: parsed.appName.trim(),
    tagline: parsed.tagline.trim(),
    logoUrl: safeLogo,
    primaryColor: validateHexColor(parsed.primaryColor),
    accentColor: validateHexColor(parsed.accentColor),
    surfaceColor: validateHexColor(parsed.surfaceColor),
    ideSurfaceColor: validateHexColor(parsed.ideSurfaceColor),
  };

  const saved = await prisma.brandConfig.upsert({
    where: { id: "default" },
    update: data,
    create: { id: "default", ...data },
  });

  return {
    appName: saved.appName,
    tagline: saved.tagline,
    logoUrl: saved.logoUrl,
    primaryColor: saved.primaryColor,
    accentColor: saved.accentColor,
    surfaceColor: saved.surfaceColor,
    ideSurfaceColor: saved.ideSurfaceColor,
  };
}
