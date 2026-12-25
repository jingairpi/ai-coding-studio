"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { Code2 } from "lucide-react";
import type { BrandConfig } from "@ais/shared";

interface BrandContextValue {
  brand: BrandConfig;
  setBrand: (next: BrandConfig) => void;
}

const DEFAULT_BRAND: BrandConfig = {
  appName: "AI Interview Studio",
  tagline: "Technical Assessment Platform",
  logoUrl: null,
  primaryColor: "#4f46e5",
  accentColor: "#059669",
  surfaceColor: "#f8fafc",
  ideSurfaceColor: "#0f172a",
};

const BrandContext = createContext<BrandContextValue>({
  brand: DEFAULT_BRAND,
  setBrand: () => undefined,
});

function applyBrandCssVars(brand: BrandConfig) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.style.setProperty("--brand-primary", brand.primaryColor);
  root.style.setProperty("--brand-accent", brand.accentColor);
  root.style.setProperty("--brand-surface", brand.surfaceColor);
  root.style.setProperty("--brand-ide-surface", brand.ideSurfaceColor);
}

export function BrandProvider({
  initialBrand,
  children,
}: {
  initialBrand: BrandConfig;
  children: React.ReactNode;
}) {
  const [brand, setBrandState] = useState<BrandConfig>(initialBrand);

  useEffect(() => {
    applyBrandCssVars(brand);
  }, [brand]);

  const setBrand = useCallback((next: BrandConfig) => {
    setBrandState(next);
    applyBrandCssVars(next);
  }, []);

  return (
    <BrandContext.Provider value={{ brand, setBrand }}>{children}</BrandContext.Provider>
  );
}

export function useBrand(): BrandContextValue {
  return useContext(BrandContext);
}

export function BrandMark({ size = "md" }: { size?: "sm" | "md" | "lg" }) {
  const { brand } = useBrand();
  const dims =
    size === "sm" ? "h-7 w-7" : size === "lg" ? "h-10 w-10" : "h-8 w-8";
  const iconDims =
    size === "sm" ? "h-3.5 w-3.5" : size === "lg" ? "h-5 w-5" : "h-4 w-4";

  if (brand.logoUrl) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={brand.logoUrl}
        alt={brand.appName}
        data-testid="brand-logo-img"
        className={`${dims} rounded-lg object-contain bg-white/90 border border-slate-200/70 p-0.5 shrink-0`}
      />
    );
  }

  return (
    <div
      data-testid="brand-logo-fallback"
      style={{ backgroundColor: brand.primaryColor }}
      className={`${dims} rounded-lg text-white flex items-center justify-center shadow-xs shrink-0`}
    >
      <Code2 className={iconDims} />
    </div>
  );
}
