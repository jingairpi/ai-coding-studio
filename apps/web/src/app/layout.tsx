import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "AI Interview Studio — Technical Assessment Platform",
  description:
    "Configurable AI-assisted coding interview workspace, live interviewer console, grounded rubric evaluation, and admin analytics.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
