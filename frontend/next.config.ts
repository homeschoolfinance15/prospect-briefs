import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-contained server in .next/standalone for the Docker image (frontend/Dockerfile).
  output: "standalone",
  poweredByHeader: false,
};

export default nextConfig;
