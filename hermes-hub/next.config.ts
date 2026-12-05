import type { NextConfig } from "next";

// Baseline security headers. CSP starts Report-Only with 'unsafe-inline':
// Next's inline runtime is not nonce'd here yet, so enforcing would break
// hydration — tighten once nonces are wired.
const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Content-Security-Policy-Report-Only",
    value: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://*.supabase.co wss://*.supabase.co",
  },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  // Keep isolated UI checks from sharing cache/locks with a signed-in dev server.
  distDir: process.env.HERMES_UI_CHECK === "true" ? ".next-ui" : ".next",
  // The resume upload route reads a staged file by a computed path, which
  // makes Turbopack's file tracer give up and glob the whole project into that
  // route's trace (1,600+ files including claw3d/ and runtime-worker/). The
  // route only needs its own code, so keep the unrelated trees out.
  outputFileTracingExcludes: {
    "/api/personal/job-hunt/resume": [
      "./agent-plugins/**",
      "./app/**",
      "./browser-worker/**",
      "./claw3d/**",
      "./components/**",
      "./docs/**",
      "./e2e/**",
      "./infra/**",
      "./model-gateway/**",
      "./public/**",
      "./runtime-worker/**",
      "./supabase/**",
    ],
  },
  experimental: {
    // The proxy (middleware) buffers request bodies up to this size; the
    // default 10MB silently truncated personal-import uploads (real Google
    // Takeout / ChatGPT zips are routinely >10MB), so the streaming multipart
    // route never saw the full file. Match the route's own ~200MB cap.
    proxyClientMaxBodySize: "220mb",
  },
  async headers() {
    return [{ headers: securityHeaders, source: "/(.*)" }];
  },
};

export default nextConfig;
