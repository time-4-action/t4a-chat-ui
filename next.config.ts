import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // The app shows its pictures with a plain img, so the picture service (/_next/image) is off.
  // To use next/image, list the allowed addresses and set maximumRedirects: 0.
  images: { unoptimized: true },
  experimental: {
    serverActions: {
      bodySizeLimit: "20mb",
    },
  },
};

export default nextConfig;
