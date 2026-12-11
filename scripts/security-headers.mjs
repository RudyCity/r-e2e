#!/usr/bin/env node
// Fail when a response is missing the security headers the adapter requires,
// or when a cookie lacks the flags the adapter requires.
//
//   node scripts/security-headers.mjs --config .e2e/security-headers.json \
//     --out tmp/e2e/security-headers.json
//
// Config:
//   {
//     "baseUrl": "http://127.0.0.1:3000",
//     "require": {
//       "contentSecurityPolicy": true,
//       "cspMustContain": ["default-src 'self'"],
//       "clickjacking": true,
//       "nosniff": true,
//       "referrerPolicy": true,
//       "permissionsPolicy": true,
//       "hsts": "auto",              // true | false | "auto" (https only)
//       "hstsMinAgeSeconds": 31536000,
//       "forbiddenHeaders": ["x-powered-by"],
//       "cookies": {
//         "httpOnly": true,
//         "secure": "auto",          // true | false | "auto" (https only)
//         "sameSite": true,
//         "allowHttpOnly": ["csrf_token"]
//       }
//     },
//     "checks": [
//       { "name": "home page", "path": "/" },
//       { "name": "login sets a hardened cookie", "method": "POST",
//         "path": "/api/auth/login", "expectStatus": 200,
//         "body": { "username": { "env": "E2E_USER" }, "password": { "env": "E2E_PASS" } } }
//     ]
//   }
//
// Environment references in a check body are resolved from the process
// environment, exactly like the shape manifest. Redirects are not followed:
// a login that answers 302 with a cookie is checked as that 302. Cookie
// values are never printed; only names and flags are recorded.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { config: ".e2e/security-headers.json", out: "", base: "", timeout: 15000 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--config") args.config = argv[++index];
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--base") args.base = argv[++index];
    else if (arg === "--timeout") args.timeout = Number(argv[++index]);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/security-headers.mjs [--config .e2e/security-headers.json] [--out file] [--base url] [--timeout ms]");
      process.exit(0);
    }
  }
  return args;
}

function resolveEnv(value) {
  if (Array.isArray(value)) return value.map(resolveEnv);
  if (value !== null && typeof value === "object") {
    if (Object.keys(value).length === 1 && typeof value.env === "string") {
      const resolved = process.env[value.env];
      if (resolved === undefined || resolved === "") throw new Error(`security-headers: missing environment variable ${value.env}`);
      return resolved;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveEnv(item)]));
  }
  return value;
}

const DEFAULT_REQUIRE = {
  contentSecurityPolicy: true,
  cspMustContain: [],
  clickjacking: true,
  nosniff: true,
  referrerPolicy: true,
  permissionsPolicy: true,
  hsts: "auto",
  hstsMinAgeSeconds: 31536000,
  forbiddenHeaders: ["x-powered-by"],
  cookies: { httpOnly: true, secure: "auto", sameSite: true, allowHttpOnly: [] },
};

function parseCookie(line) {
  const parts = String(line).split(";").map((part) => part.trim());
  const [pair = "", ...attributes] = parts;
  const at = pair.indexOf("=");
  const cookie = {
    name: at >= 0 ? pair.slice(0, at) : pair,
    httpOnly: false,
    secure: false,
    sameSite: null,
  };
  for (const attribute of attributes) {
    const lower = attribute.toLowerCase();
    if (lower === "httponly") cookie.httpOnly = true;
    else if (lower === "secure") cookie.secure = true;
    else if (lower.startsWith("samesite=")) cookie.sameSite = attribute.slice(attribute.indexOf("=") + 1).trim() || null;
  }
  return cookie;
}

function frameAncestorsProtects(csp) {
  if (!csp) return false;
  for (const directive of csp.split(";")) {
    const tokens = directive.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens[0] === "frame-ancestors") return !tokens.slice(1).includes("*");
  }
  return false;
}

function checkResponse({ check, url, status, headers, cookies, requireConfig }) {
  const findings = [];
  const fail = (checkName, detail) => findings.push({ check: checkName, detail, severity: "fail" });
  const skip = (checkName, detail) => findings.push({ check: checkName, detail, severity: "skip" });
  const isHttps = url.protocol === "https:";
  const expected = check.expectStatus ?? check.allowStatus;
  if (typeof expected === "number" && status !== expected) fail("status", `expected ${expected}, got ${status}`);
  else if (Array.isArray(expected) && !expected.includes(status)) fail("status", `expected one of ${expected.join(", ")}, got ${status}`);
  else if (expected === undefined && status >= 400) fail("status", `got ${status}; set expectStatus or allowStatus if an error response is the target`);

  const get = (name) => headers.get(name);

  if (requireConfig.contentSecurityPolicy) {
    const csp = get("content-security-policy");
    if (!csp) fail("content-security-policy", "missing content-security-policy");
    else {
      for (const token of requireConfig.cspMustContain ?? []) {
        if (!csp.toLowerCase().includes(String(token).toLowerCase())) fail("content-security-policy", `missing "${token}"`);
      }
    }
  }

  if (requireConfig.clickjacking) {
    const frameOptions = (get("x-frame-options") ?? "").trim().toUpperCase();
    const cspProtects = frameAncestorsProtects(get("content-security-policy"));
    if (["DENY", "SAMEORIGIN"].includes(frameOptions) || cspProtects) {
      // protected by at least one mechanism
    } else if (frameOptions !== "") {
      fail("clickjacking", `x-frame-options "${frameOptions}" is not DENY or SAMEORIGIN and CSP has no frame-ancestors`);
    } else {
      fail("clickjacking", "missing clickjacking protection (x-frame-options or CSP frame-ancestors)");
    }
  }

  if (requireConfig.nosniff) {
    if ((get("x-content-type-options") ?? "").trim().toLowerCase() !== "nosniff") {
      fail("x-content-type-options", "missing or not \"nosniff\"");
    }
  }

  if (requireConfig.referrerPolicy && !get("referrer-policy")?.trim()) {
    fail("referrer-policy", "missing referrer-policy");
  }

  if (requireConfig.permissionsPolicy && !get("permissions-policy")?.trim()) {
    fail("permissions-policy", "missing permissions-policy");
  }

  const hstsRequired = requireConfig.hsts === true || (requireConfig.hsts === "auto" && isHttps);
  if (requireConfig.hsts === "auto" && !isHttps) {
    skip("strict-transport-security", "not required over http; required automatically once the base URL is https");
  } else if (hstsRequired) {
    const hsts = get("strict-transport-security") ?? "";
    const maxAge = Number(/max-age\s*=\s*(\d+)/i.exec(hsts)?.[1] ?? Number.NaN);
    if (!hsts) fail("strict-transport-security", "missing strict-transport-security");
    else if (!Number.isFinite(maxAge)) fail("strict-transport-security", `no numeric max-age in "${hsts}"`);
    else if (maxAge < (requireConfig.hstsMinAgeSeconds ?? 31536000)) {
      fail("strict-transport-security", `max-age ${maxAge} is below ${requireConfig.hstsMinAgeSeconds ?? 31536000}`);
    }
  }

  for (const name of requireConfig.forbiddenHeaders ?? []) {
    const value = get(String(name).toLowerCase());
    if (value !== null && value !== undefined) fail("forbidden-header", `${name} is present and must not be`);
  }

  const cookieRules = requireConfig.cookies ?? {};
  const secureRequired = cookieRules.secure === true || (cookieRules.secure === "auto" && isHttps);
  for (const cookie of cookies) {
    if (cookieRules.httpOnly && !cookie.httpOnly && !(cookieRules.allowHttpOnly ?? []).includes(cookie.name)) {
      fail("cookie-httponly", `cookie ${cookie.name} has no HttpOnly flag`);
    }
    if (cookieRules.secure === "auto" && !isHttps) {
      skip("cookie-secure", `cookie ${cookie.name}: Secure is skipped over http (browsers reject it there)`);
    } else if (secureRequired && !cookie.secure) {
      fail("cookie-secure", `cookie ${cookie.name} has no Secure flag`);
    }
    if (cookieRules.sameSite) {
      const sameSite = (cookie.sameSite ?? "").toLowerCase();
      if (!["lax", "strict", "none"].includes(sameSite)) {
        fail("cookie-samesite", `cookie ${cookie.name} has no SameSite=Lax/Strict/None`);
      } else if (sameSite === "none" && !cookie.secure) {
        fail("cookie-samesite", `cookie ${cookie.name} uses SameSite=None without Secure`);
      }
    }
  }

  return findings;
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.config, "utf8"));
const baseUrl = (args.base || config.baseUrl || process.env.E2E_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) throw new Error("security-headers: set baseUrl in the config, --base, or E2E_BASE_URL");
const checks = config.checks ?? [];
if (checks.length === 0) throw new Error("security-headers: the config has no checks; nothing would be verified");
const requireConfig = {
  ...DEFAULT_REQUIRE,
  ...(config.require ?? {}),
  cookies: { ...DEFAULT_REQUIRE.cookies, ...(config.require?.cookies ?? {}) },
};

const rows = [];
for (const check of checks) {
  const label = check.name ?? check.path ?? "(unnamed check)";
  const url = new URL(check.path ?? "/", `${baseUrl}/`);
  const init = {
    method: check.method ?? "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(args.timeout),
    // connection: close so no pooled keep-alive socket outlives the gate;
    // a natural exit must not wait on the server's keep-alive timeout.
    headers: { connection: "close", ...(check.headers ?? {}) },
  };
  if (check.body !== undefined) {
    init.headers["content-type"] = init.headers["content-type"] ?? "application/json";
    init.body = JSON.stringify(resolveEnv(check.body));
  }
  const started = performance.now();
  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    const row = {
      name: label,
      path: check.path ?? "/",
      method: init.method,
      status: null,
      ms: Math.round(performance.now() - started),
      pass: false,
      findings: [{ check: "request", detail: `request failed: ${error.message}`, severity: "fail" }],
    };
    rows.push(row);
    console.log(`FAIL  ${label}  ${check.path ?? "/"}`);
    console.log(`  request failed: ${error.message}`);
    continue;
  }
  // The body is never inspected; cancel it now so its socket is released
  // instead of lingering at process exit.
  if (response.body) await response.body.cancel().catch(() => {});
  const cookieLines = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")] : []);
  const cookies = cookieLines.map(parseCookie);
  const findings = checkResponse({ check, url, status: response.status, headers: response.headers, cookies, requireConfig });
  const failures = findings.filter((finding) => finding.severity === "fail");
  const headerEvidence = {};
  for (const name of ["content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy", "permissions-policy", "strict-transport-security"]) {
    const value = response.headers.get(name);
    if (value !== null) headerEvidence[name] = value;
  }
  rows.push({
    name: label,
    path: check.path ?? "/",
    method: init.method,
    status: response.status,
    ms: Math.round(performance.now() - started),
    headers: headerEvidence,
    cookies,
    findings,
    pass: failures.length === 0,
  });
  console.log(`${failures.length === 0 ? "PASS" : "FAIL"}  ${label}  ${response.status}`);
  for (const finding of failures) console.log(`  ${finding.check}: ${finding.detail}`);
}

const failedRows = rows.filter((row) => !row.pass);
const payload = {
  generatedAt: new Date().toISOString(),
  baseUrl,
  totals: { targets: rows.length, passed: rows.length - failedRows.length, failed: failedRows.length, findings: rows.reduce((total, row) => total + row.findings.filter((finding) => finding.severity === "fail").length, 0) },
  rows,
};
if (args.out) {
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(payload, null, 2));
  console.log(`json: ${args.out}`);
}
console.log(`\n${payload.totals.passed}/${payload.totals.targets} targets passed, ${payload.totals.findings} finding(s)`);
// exitCode, not exit(1): undici keep-alive sockets may still be closing, and
// process.exit racing them crashes libuv on Windows (UV_HANDLE_CLOSING).
if (failedRows.length > 0) process.exitCode = 1;
