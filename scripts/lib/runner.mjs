// Minimal, dependency-free harness for an end-to-end matrix.
// Runs on Node 20+ and Bun. No build step.

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|api[-_]?key/i;

export function redact(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? "[REDACTED]" : redact(item, depth + 1);
    }
    return out;
  }
  return value;
}

export function truncate(value, max = 600) {
  const text = typeof value === "string" ? value : JSON.stringify(redact(value));
  if (text === undefined) return "";
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** Read an environment variable. Never put the value in a file or a log. */
export function env(name, { required = true, fallback } = {}) {
  const value = process.env[name];
  if (value === undefined || value === "") {
    if (required) throw new Error(`Missing environment variable ${name}`);
    return fallback;
  }
  return value;
}

export class Client {
  constructor({ baseUrl, headers = {}, timeoutMs = 30000 } = {}) {
    if (!baseUrl) throw new Error("baseUrl is required");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.defaultHeaders = headers;
    this.timeoutMs = timeoutMs;
    this.cookie = "";
  }

  /** @returns {Promise<{status:number, body:any, text:string, headers:Headers, ms:number}>} */
  async call(method, path, options = {}) {
    const headers = { ...this.defaultHeaders, ...(options.headers ?? {}) };
    if (this.cookie) headers.cookie = this.cookie;
    const init = { method, headers, signal: AbortSignal.timeout(this.timeoutMs) };

    if (options.form instanceof FormData) {
      init.body = options.form;
    } else if (options.raw !== undefined) {
      init.body = options.raw;
    } else if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    const started = performance.now();
    const response = await fetch(`${this.baseUrl}${path}`, init);
    const ms = performance.now() - started;
    const text = await response.text();
    this.#absorb(response.headers);

    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body, text, headers: response.headers, ms };
  }

  #absorb(headers) {
    const list = headers.getSetCookie?.() ?? (headers.get("set-cookie") ? [headers.get("set-cookie")] : []);
    if (list.length === 0) return;
    const jar = new Map(
      this.cookie
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const at = part.indexOf("=");
          return [part.slice(0, at), part.slice(at + 1)];
        }),
    );
    for (const entry of list) {
      const pair = entry.split(";")[0]?.trim() ?? "";
      const at = pair.indexOf("=");
      if (at < 0) continue;
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (value === "" || value === "deleted") jar.delete(name);
      else jar.set(name, value);
    }
    this.cookie = [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

export function createClient(options) {
  return new Client(options);
}

/** Poll an async predicate until it returns a truthy value. */
export async function until(predicate, { timeout = 10000, interval = 250, label = "condition" } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await predicate();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`timed out after ${timeout} ms waiting for ${label}`);
}

/** Retry a transient operation. Use it for reads, never for a write that is not idempotent. */
export async function retry(operation, { attempts = 3, delay = 300, label = "request" } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delay * attempt));
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${lastError?.message ?? lastError}`, { cause: lastError });
}

/** Read a nested value with a dotted path, without throwing on a missing branch. */
export function at(value, path, fallback = undefined) {
  const parts = Array.isArray(path) ? path : String(path).split(".");
  let cursor = value;
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return fallback;
    cursor = Array.isArray(cursor) && /^\d+$/.test(part) ? cursor[Number(part)] : cursor[part];
  }
  return cursor === null || cursor === undefined ? fallback : cursor;
}

/** POST a GraphQL document and return the raw response for the caller to assert. */
export async function graphql(client, path, query, variables = undefined, options = {}) {
  return client.call("POST", path, { ...options, body: { query, variables } });
}

function area(name) {
  console.log(`\n== ${name} ==`);
}

/** Collects checks, redacts failure detail, and writes the evidence file. */
export function createSuite({ name = "e2e", outFile = "tmp/e2e/hasil.json" } = {}) {
  const checks = [];
  const areas = new Map();
  let current = "general";
  let passed = 0;
  let failed = 0;

  function record(label, ok, detail) {
    checks.push({ area: current, label, pass: ok, detail: ok ? undefined : truncate(detail) });
    const entry = areas.get(current) ?? { area: current, pass: 0, total: 0 };
    entry.total += 1;
    if (ok) {
      entry.pass += 1;
      passed += 1;
      console.log(`PASS  ${label}`);
    } else {
      failed += 1;
      console.log(`FAIL  ${label}${detail === undefined ? "" : ` -> ${truncate(detail, 300)}`}`);
    }
    areas.set(current, entry);
  }

  return {
    get failed() {
      return failed;
    },
    area(next) {
      current = next;
      area(next);
    },
    check(label, condition, detail) {
      record(label, Boolean(condition), detail);
      return Boolean(condition);
    },
    status(label, result, expected) {
      const ok = result?.status === expected;
      record(label, ok, ok ? undefined : { status: result?.status, body: result?.body });
      return ok;
    },
    statusOneOf(label, result, expected) {
      const ok = expected.includes(result?.status);
      record(label, ok, ok ? undefined : { status: result?.status, body: result?.body, expected });
      return ok;
    },
    skip(label, reason) {
      checks.push({ area: current, label, pass: null, skipped: true, reason });
      console.log(`SKIP  ${label}${reason ? ` -> ${reason}` : ""}`);
    },
    observe(label, value) {
      const observed = truncate(value, 300);
      checks.push({ area: current, label, observed });
      console.log(`OBS   ${label}${observed ? ` -> ${observed}` : ""}`);
    },
    write(file = outFile) {
      const generatedAt = new Date().toISOString();
      const scored = checks.filter((entry) => typeof entry.pass === "boolean");
      const payload = {
        name,
        generatedAt,
        totals: { checks: scored.length, passed, failed },
        areas: [...areas.values()],
        checks,
      };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(payload, null, 2));
      console.log(`\n${passed}/${scored.length} passed, ${failed} failed`);
      console.log(`evidence: ${file}`);
      return { passed, failed, total: scored.length };
    },
    summary() {
      return { passed, failed, total: checks.filter((entry) => typeof entry.pass === "boolean").length };
    },
    checks,
  };
}

export function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function p95(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}

/** Sequential samples. Concurrent loops measure the queue, not the endpoint. */
export async function bench(client, path, { method = "GET", samples = 15, body, headers } = {}) {
  const times = [];
  let status = 0;
  await client.call(method, path, { body, headers }).catch(() => null);
  for (let index = 0; index < samples; index += 1) {
    const result = await client.call(method, path, { body, headers });
    times.push(result.ms);
    status = result.status;
  }
  const round = (value) => Number(value.toFixed(1));
  return {
    path,
    status,
    samples: times.length,
    medianMs: round(median(times)),
    p95Ms: round(p95(times)),
    maxMs: round(Math.max(...times)),
  };
}
