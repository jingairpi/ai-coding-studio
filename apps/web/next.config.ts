import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@ais/shared", "@ais/sandbox", "@ais/ai"],
  experimental: {
    serverActions: {
      bodySizeLimit: "2mb",
    },
  },
};

export default nextConfig;
