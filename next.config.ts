import type { NextConfig } from "next";
import { optimizedMedia } from "./data/optimizedMedia";

const contentSecurityPolicyReportOnly = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'none'",
  "connect-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "worker-src 'none'",
].join("; ");

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
      {
        source: "/images/social/mad-rocket-v1.jpg",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
        ],
      },
      {
        // Match document routes and page 404s while keeping assets and RSC responses out of scope.
        source: "/((?!_next/|_vercel/|images/|videos/|.*\\.[^/]+$).*)",
        missing: [{ type: "header", key: "rsc" }],
        headers: [{ key: "Content-Security-Policy-Report-Only", value: contentSecurityPolicyReportOnly }],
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
  async rewrites() {
    // Keep older media URLs working after their originals move out of public/.
    return Object.values(optimizedMedia).flatMap(({ src, previous }) =>
      previous.map((source) => ({ source, destination: src })),
    );
  },
};

export default nextConfig;
