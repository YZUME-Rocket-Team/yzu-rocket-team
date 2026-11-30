import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/images/social/mad-rocket-v1.jpg",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
        ],
      },
    ];
  },
  async redirects() {
    return [
      {
        source: "/budget",
        destination: "/journey-2026#budget",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
