const crypto = require("node:crypto");

// Safe to require: startAdapter() only runs under require.main.
const { verifyOfficeToken } = require("./hub-office-adapter.js");


const parseCookies = (header) => {
  const raw = typeof header === "string" ? header : "";
  if (!raw.trim()) return {};
  const out = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    out[key] = value;
  }
  return out;
};

/** Constant-time string comparison to prevent timing attacks. */
const safeCompare = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    // Compare against self to burn constant time, then return false
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
};

/** Simple in-memory rate limiter for auth attempts. */
const createRateLimiter = (maxAttempts = 10, windowMs = 60_000) => {
  const attempts = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of attempts) {
      if (now - entry.start > windowMs) attempts.delete(key);
    }
  }, windowMs);
  cleanup.unref();

  return {
    isLimited(ip) {
      const entry = attempts.get(ip);
      if (!entry) return false;
      return entry.count >= maxAttempts;
    },
    recordFailure(ip) {
      const now = Date.now();
      const entry = attempts.get(ip);
      if (!entry || now - entry.start > windowMs) {
        attempts.set(ip, { count: 1, start: now });
        return;
      }
      entry.count++;
    },
    reset(ip) {
      attempts.delete(ip);
    },
  };
};

/**
 * Resolve client IP for rate limiting.
 * When TRUSTED_PROXY=1 is set, the first value of X-Forwarded-For is used.
 * Only set TRUSTED_PROXY=1 when this server sits behind a reverse proxy that
 * you control (nginx, Caddy, Vercel edge). Without it, X-Forwarded-For is
 * ignored to prevent spoofing by direct clients.
 */
const resolveClientIp = (req) => {
  if (process.env.TRUSTED_PROXY === "1") {
    const forwarded = req.headers?.["x-forwarded-for"];
    if (typeof forwarded === "string") {
      const first = forwarded.split(",")[0]?.trim();
      if (first) return first;
    }
  }
  return req.socket?.remoteAddress || "unknown";
};

function createAccessGate(options) {
  const token = String(options?.token ?? "").trim();
  const cookieName = String(options?.cookieName ?? "studio_access").trim() || "studio_access";
  const hubSecret = String(options?.hubSecret ?? process.env.OFFICE_GATEWAY_SECRET ?? "").trim();
  // Hub HMAC mode takes precedence over the legacy static token when active.
  const hubMode = hubSecret.length >= 32;

  const enabled = hubMode || Boolean(token);
  const rateLimiter = createRateLimiter(10, 60_000);

  const getQueryHubToken = (req) => {
    try {
      return new URL(String(req.url || "/"), "http://localhost").searchParams.get("hubToken") || "";
    } catch {
      return "";
    }
  };

  const getAuthState = (req) => {
    if (!enabled) return { authorized: true, limited: false };
    const ip = resolveClientIp(req);
    const cookieHeader = req.headers?.cookie;
    const cookies = parseCookies(cookieHeader);
    let authorized = false;
    // Set when auth came from ?hubToken= so handleHttp can persist it as a cookie.
    let grantCookie = null;
    // Verified hub token payload; source of truth for tenant identity headers.
    let claims = null;
    if (hubMode) {
      claims = verifyOfficeToken(cookies[cookieName] || "", hubSecret);
      if (claims) {
        authorized = true;
      } else {
        const queryToken = getQueryHubToken(req);
        if (queryToken) {
          claims = verifyOfficeToken(queryToken, hubSecret);
          if (claims) {
            authorized = true;
            grantCookie = queryToken;
          }
        }
      }
    } else {
      authorized = safeCompare(cookies[cookieName] || "", token);
    }
    if (authorized) {
      rateLimiter.reset(ip);
      return { authorized: true, limited: false, grantCookie, claims };
    }
    if (rateLimiter.isLimited(ip)) {
      return { authorized: false, limited: true };
    }
    rateLimiter.recordFailure(ip);
    return { authorized: false, limited: rateLimiter.isLimited(ip) };
  };

  const isHealthPath = (rawUrl) => {
    const pathname = String(rawUrl || "/").split("?")[0];
    const base = (process.env.NEXT_PUBLIC_BASE_PATH || "").trim();
    return pathname === "/api/health" || (base && pathname === `${base}/api/health`);
  };

  // Tenant identity headers are only ever set by this gate from the verified
  // token payload. Strip client-sent copies unconditionally so a caller can
  // never spoof another tenant's scope on requests that reach Next.
  const stripTenantHeaders = (req) => {
    if (!req || !req.headers) return;
    delete req.headers["x-office-org"];
    delete req.headers["x-office-uid"];
  };

  const handleHttp = (req, res) => {
    stripTenantHeaders(req);
    if (!enabled) return false;
    // Liveness probe stays reachable so monitoring doesn't read the gate's 401
    // as the service being down. It exposes no tenant data.
    if (isHealthPath(req.url)) return false;
    const auth = getAuthState(req);
    if (auth.authorized && auth.grantCookie) {
      const forwardedProto = String(req.headers?.["x-forwarded-proto"] || "")
        .split(",")[0]
        .trim();
      const secure = Boolean(req.socket?.encrypted) || forwardedProto === "https";
      // Scope the grant cookie to the app's base path so the office token is
      // not sent to the hub app sharing this origin (default "/" locally).
      const cookiePath = (process.env.NEXT_PUBLIC_BASE_PATH || "").trim() || "/";
      res.setHeader(
        "Set-Cookie",
        `${cookieName}=${auth.grantCookie}; Path=${cookiePath}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`
      );
    }
    if (!auth.authorized) {
      const statusCode = auth.limited ? 429 : 401;
      if (String(req.url || "/").startsWith("/api/")) {
        res.statusCode = statusCode;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: auth.limited
              ? "Too many failed studio access attempts. Wait a minute and retry."
              : "Studio access token required. Send the configured Studio access cookie and retry.",
          })
        );
      } else {
        res.statusCode = statusCode;
        res.setHeader("Content-Type", "text/plain");
        res.end(
          auth.limited
            ? "Too many failed studio access attempts. Wait a minute and retry."
            : "Studio access token required. Set the studio_access cookie to access this page."
        );
      }
      return true;
    }
    // Hub mode: stamp the tenant scope from the verified token so downstream
    // routes (e.g. the task store) can trust these headers.
    if (auth.claims && req.headers) {
      req.headers["x-office-org"] = auth.claims.org;
      req.headers["x-office-uid"] = auth.claims.uid;
    }
    return false;
  };

  const allowUpgrade = (req) => {
    if (!enabled) return true;
    return getAuthState(req).authorized;
  };

  return { enabled, handleHttp, allowUpgrade };
}

module.exports = { createAccessGate };
