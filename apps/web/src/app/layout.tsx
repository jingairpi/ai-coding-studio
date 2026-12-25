import type { Metadata } from "next";
import { getBrandConfig } from "@/lib/branding";
import { BrandProvider } from "@/components/BrandProvider";
import "./globals.css";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const brand = await getBrandConfig();
  return {
    title: `${brand.appName} — ${brand.tagline}`,
    description:
      "Configurable AI-assisted coding interview workspace, live interviewer console, grounded rubric evaluation, and admin analytics.",
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const brand = await getBrandConfig();

  return (
    <html
      lang="en"
      style={
        {
          "--brand-primary": brand.primaryColor,
          "--brand-accent": brand.accentColor,
          "--brand-surface": brand.surfaceColor,
          "--brand-ide-surface": brand.ideSurfaceColor,
        } as React.CSSProperties
      }
    >
      <body className="min-h-screen antialiased">
        <BrandProvider initialBrand={brand}>{children}</BrandProvider>
      </body>
    </html>
  );
}
