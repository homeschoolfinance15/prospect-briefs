import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // mysql2 uses Node built-ins (net/tls); keep it out of the server bundle.
  serverExternalPackages: ["mysql2"],
  poweredByHeader: false,
};

export default nextConfig;
