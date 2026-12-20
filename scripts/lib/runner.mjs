// Minimal, dependency-free harness for an end-to-end matrix.
// Runs on Node 20+ and Bun. No build step.

import { writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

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
    if (options.correlationId) headers["x-e2e-correlation-id"] = options.correlationId;
    if (this.cookie) headers.cookie = this.cookie;
    const init = { method, headers, signal: options.signal ?? AbortSignal.timeout(this.timeoutMs) };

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
export function createSuite({ name = "e2e", outFile = "tmp/e2e/hasil.json", dataset = null } = {}) {
  const checks = [];
  const areas = new Map();
  let current = "general";
  let passed = 0;
  let failed = 0;
  const flows = [];

  function saveFlows(file = outFile) {
    const journal = `${file}.flows.json`;
    const temporary = `${journal}.tmp`;
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(temporary, JSON.stringify({ name, generatedAt: new Date().toISOString(), flows }, null, 2));
    renameSync(temporary, journal);
  }

  function record(label, ok, detail, tags = []) {
    const cleaned = [...new Set((Array.isArray(tags) ? tags : [tags]).filter((tag) => typeof tag === "string" && tag.length > 0))];
    const checkEntry = { area: current, label, pass: ok, detail: ok ? undefined : truncate(detail) };
    if (cleaned.length > 0) checkEntry.tags = cleaned;
    checks.push(checkEntry);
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
    check(label, condition, detail, tags = []) {
      record(label, Boolean(condition), detail, tags);
      return Boolean(condition);
    },
    /**
     * A write action in the entity matrix. Tags the check
     * `write`, `entity:<entity>`, `verb:<verb>` so coverage can prove every
     * declared entity was exercised for create, edit, and delete. `verb` is
     * whatever the adapter names it; check-coverage treats update as edit.
     */
    action(entity, verb, label, condition, detail) {
      record(label, Boolean(condition), detail, ["write", `entity:${entity}`, `verb:${verb}`]);
      return Boolean(condition);
    },
    /**
     * Final assertion for a complete user journey, tagged `feature:<name>`.
     * Call only after the flow ran from its starting state through its
     * terminal result and that result was verified after a read/reload.
     */
    feature(name, label, condition, detail) {
      record(label, Boolean(condition), detail, ["feature", `feature:${name}`]);
      return Boolean(condition);
    },
    /**
     * Journal a critical journey incrementally so an interrupted process leaves
     * a running/failed flow record instead of looking like a completed pass.
     * Call step in declared order and complete only after the terminal state is
     * re-read and verified.
     */
    flow(flowName, expectedSteps) {
      if (!flowName || !Array.isArray(expectedSteps) || expectedSteps.length === 0) {
        throw new Error("flow requires a name and a non-empty ordered step list");
      }
      if (flows.some((entry) => entry.name === flowName)) throw new Error(`duplicate flow name: ${flowName}`);
      const flow = {
        name: flowName,
        correlationId: randomUUID(),
        status: "running",
        startedAt: new Date().toISOString(),
        lastProgressAt: new Date().toISOString(),
        currentStep: null,
        steps: expectedSteps.map((label) => ({ label, status: "pending" })),
      };
      flows.push(flow);
      saveFlows();
      const fail = (label, detail) => {
        flow.status = "failed";
        flow.finishedAt = new Date().toISOString();
        flow.lastProgressAt = flow.finishedAt;
        flow.failure = { label, detail: truncate(detail) };
        saveFlows();
        record(`${flowName}: ${label}`, false, detail, ["flow", `flow:${flowName}`]);
        return false;
      };
      return {
        correlationId: flow.correlationId,
        begin(label) {
          if (flow.status !== "running") return false;
          const step = flow.steps.find((entry) => entry.status === "pending");
          if (!step || step.label !== label) return fail(label, `unexpected step start; expected "${step?.label ?? "complete"}"`);
          flow.currentStep = label;
          flow.stepStartedAt = new Date().toISOString();
          flow.lastProgressAt = flow.stepStartedAt;
          saveFlows();
          return true;
        },
        heartbeat() {
          if (flow.status !== "running") return false;
          flow.lastHeartbeatAt = new Date().toISOString();
          saveFlows();
          return true;
        },
        async runStep(label, operation, { timeoutMs = 30000, heartbeatMs = 5000 } = {}) {
          if (typeof operation !== "function" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new Error("runStep requires an operation and a positive timeoutMs");
          }
          if (!this.begin(label)) throw new Error(`flow ${flowName} could not begin step ${label}`);
          const controller = new AbortController();
          let timeout;
          const heartbeat = setInterval(() => {
            flow.lastHeartbeatAt = new Date().toISOString();
            saveFlows();
          }, Math.max(100, heartbeatMs));
          heartbeat.unref?.();
          try {
            const result = await Promise.race([
              Promise.resolve().then(() => operation({ signal: controller.signal, correlationId: flow.correlationId })),
              new Promise((_, reject) => {
                timeout = setTimeout(() => {
                  controller.abort();
                  reject(new Error(`timed out after ${timeoutMs} ms in flow ${flowName} step "${label}"`));
                }, timeoutMs);
              }),
            ]);
            this.step(label, true);
            return result;
          } catch (error) {
            this.fail(label, error);
            throw error;
          } finally {
            clearTimeout(timeout);
            clearInterval(heartbeat);
          }
        },
        step(label, condition = true, detail) {
          if (flow.status !== "running") return false;
          const step = flow.steps.find((entry) => entry.status === "pending");
          if (!step || step.label !== label || (flow.currentStep && flow.currentStep !== label)) {
            return fail(label, `unexpected step; expected "${flow.currentStep ?? step?.label ?? "complete"}"`);
          }
          if (!flow.currentStep) flow.stepStartedAt = new Date().toISOString();
          flow.currentStep = label;
          step.status = condition ? "passed" : "failed";
          step.finishedAt = new Date().toISOString();
          flow.lastProgressAt = step.finishedAt;
          if (condition) flow.lastCompletedStep = label;
          if (!condition) return fail(label, detail);
          flow.currentStep = null;
          flow.stepStartedAt = null;
          saveFlows();
          record(`${flowName}: ${label}`, true, undefined, ["flow", `flow:${flowName}`]);
          return true;
        },
        complete(label, condition = true, detail) {
          if (flow.status !== "running") return false;
          const pending = flow.steps.find((entry) => entry.status === "pending");
          if (pending) return fail(label, `cannot complete before step "${pending.label}"`);
          if (!condition) return fail(label, detail);
          flow.status = "completed";
          flow.currentStep = null;
          flow.finishedAt = new Date().toISOString();
          flow.lastProgressAt = flow.finishedAt;
          record(label, true, undefined, ["flow", `flow:${flowName}`, "feature", `feature:${flowName}`]);
          saveFlows();
          return true;
        },
        fail(label, detail) {
          if (flow.status !== "running") return false;
          return fail(label, detail);
        },
      };
    },
    /**
     * A business rule assertion (billing, commission, refund, quota,
     * provisioning, signature). Tagged `business` and `rule:<name>`.
     */
    rule(name, label, condition, detail) {
      record(label, Boolean(condition), detail, ["business", `rule:${name}`]);
      return Boolean(condition);
    },
    /**
     * A boundary probe. `kind` is invariant, race, rate-limit, destructive, or
     * a project-specific category declared in the coverage file.
     */
    probe(kind, label, condition, detail) {
      record(label, Boolean(condition), detail, ["probe", `probe:${kind}`]);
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
    /**
     * Assert that the parts add up to the whole: money lines to an order
     * total, stock events to a counter, votes to a turnout. `parts` must be
     * finite numbers; anything else is a failed check, never a coerced pass.
     * Pass a tolerance for floating-point money, and say so in the label.
     */
    invariant(label, parts, whole, tolerance = 0, tags = []) {
      const list = Array.isArray(parts) ? parts : [];
      const allFinite = list.every((part) => typeof part === "number" && Number.isFinite(part));
      const sum = allFinite ? list.reduce((total, part) => total + part, 0) : Number.NaN;
      const ok = allFinite && typeof whole === "number" && Number.isFinite(whole) && Math.abs(sum - whole) <= tolerance;
      record(label, ok, ok ? undefined : {
        sum: Number.isFinite(sum) ? Number(sum.toFixed(6)) : null,
        whole,
        tolerance,
        parts: list.slice(0, 20),
        ...(allFinite ? {} : { reason: "whole and every part must be finite numbers" }),
      }, ["probe", "probe:invariant", ...(Array.isArray(tags) ? tags : [])]);
      return ok;
    },
    skip(label, reason, tags = []) {
      const entry = { area: current, label, pass: null, skipped: true, reason };
      const cleaned = [...new Set((Array.isArray(tags) ? tags : [tags]).filter((tag) => typeof tag === "string" && tag.length > 0))];
      if (cleaned.length > 0) entry.tags = cleaned;
      checks.push(entry);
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
        ...(flows.length > 0 ? { flows } : {}),
        ...(dataset && typeof dataset === "object" ? { dataset } : {}),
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

/**
 * Run thunks concurrently and return every outcome in order. This is the
 * shape a race probe needs: two writes at once, then assert exactly one
 * winner. A rejected thunk is reported, never thrown, so the caller judges
 * each slot instead of losing the whole batch to the first failure.
 */
export async function concurrent(tasks) {
  return Promise.allSettled((tasks ?? []).map((task) => (typeof task === "function" ? task() : task)));
}

/**
 * Walk a paginated list endpoint and collect every row.
 *
 *   const page = await collectPages(client, "/api/items", { pageSize: 50 });
 *   suite.check("no row appears twice across pages", page.duplicates.length === 0, page.duplicates);
 *   suite.check("the walk collected the declared total", page.items.length === page.declaredTotal, page.declaredTotal);
 *
 * Stops on an empty page, on a short page (when `pageSize` is set), when the
 * declared total is reached, or at `maxPages` (`truncated: true`). Duplicate
 * ids are collected, not thrown, because a duplicate row is a product
 * finding the report must name. Any client with a `call` method works, which
 * keeps the helper unit-testable without a server.
 */
export async function collectPages(client, path, options = {}) {
  const {
    pageParam = "page",
    sizeParam = "limit",
    pageSize,
    startPage = 1,
    maxPages = 200,
    itemsOf = (body) => (Array.isArray(body) ? body : body?.items ?? body?.data ?? body?.rows ?? []),
    totalOf = (body) => body?.total ?? body?.count ?? body?.pagination?.total ?? body?.meta?.total,
    idOf = (item) => item?.id,
  } = options;
  const separator = path.includes("?") ? "&" : "?";
  const items = [];
  const pages = [];
  const seen = new Map();
  const duplicates = new Set();
  let declaredTotal;
  let truncated = false;

  for (let page = startPage; page < startPage + maxPages; page += 1) {
    const size = pageSize === undefined ? "" : `${sizeParam}=${encodeURIComponent(pageSize)}&`;
    const result = await client.call("GET", `${path}${separator}${size}${pageParam}=${page}`);
    if (result.status !== 200) throw new Error(`collectPages: GET page ${page} returned ${result.status}`);
    const rows = itemsOf(result.body) ?? [];
    if (!Array.isArray(rows)) throw new Error(`collectPages: page ${page} did not yield a list`);
    const total = totalOf(result.body);
    if (typeof total === "number" && Number.isFinite(total)) declaredTotal = total;
    pages.push({ page, count: rows.length });
    for (const row of rows) {
      const id = idOf(row);
      if (id !== undefined && id !== null) {
        const key = String(id);
        if (seen.has(key)) duplicates.add(id);
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      items.push(row);
    }
    if (rows.length === 0) break;
    if (declaredTotal !== undefined && seen.size >= declaredTotal) break;
    if (pageSize !== undefined && rows.length < pageSize) break;
    if (page === startPage + maxPages - 1) truncated = true;
  }

  return {
    items,
    pages,
    declaredTotal,
    uniqueCount: seen.size,
    duplicates: [...duplicates],
    truncated,
    complete: !truncated,
  };
}

/**
 * Collect server-sent events from a full URL until the stream ends, the
 * timeout fires, or `maxEvents` arrive. Frames are normalised to
 * `{ event, id, data, json }`; `json` is the parsed body when it parses,
 * otherwise undefined and the raw text stays in `data`. Comment lines and
 * keep-alive pings are skipped. On timeout the promise rejects with the
 * partial list attached as `error.events`, so a stream that stalls is
 * evidence, not a hang.
 */
export async function collectSse(url, { headers = {}, timeoutMs = 10000, maxEvents = Number.POSITIVE_INFINITY } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events = [];
  try {
    const response = await fetch(url, { headers: { accept: "text/event-stream", ...headers }, signal: controller.signal });
    if (!response.ok) throw new Error(`collectSse: ${url} returned ${response.status}`);
    if (!response.body) throw new Error("collectSse: response has no body stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const dispatch = (frame) => {
      const event = { event: "message", id: undefined, data: "" };
      const dataLines = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith(":")) continue;
        const field = line.split(":", 1)[0];
        const value = line.slice(field.length + 1).replace(/^ /, "");
        if (field === "data") dataLines.push(value);
        else if (field === "event") event.event = value;
        else if (field === "id") event.id = value;
      }
      if (dataLines.length === 0 && event.id === undefined) return;
      event.data = dataLines.join("\n");
      try {
        event.json = JSON.parse(event.data);
      } catch {
        event.json = undefined;
      }
      events.push(event);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        dispatch(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        if (events.length >= maxEvents) {
          await reader.cancel().catch(() => {});
          return events;
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim() !== "") dispatch(buffer);
    return events;
  } catch (error) {
    if (controller.signal.aborted) {
      const timeout = new Error(`collectSse: timed out after ${timeoutMs} ms with ${events.length} event(s)`);
      timeout.events = events;
      timeout.cause = error;
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Collect WebSocket messages from a full `ws://`/`wss://` URL until the
 * socket closes, the timeout fires, or `maxEvents` arrive. String messages
 * are JSON-parsed when possible (`{ data, json }`); binary frames are
 * reported as `{ data: "[binary N bytes]" }` because raw bytes are not
 * evidence a report can carry. On timeout the promise rejects with the
 * partial list attached as `error.events`.
 */
export async function collectWs(url, { timeoutMs = 10000, maxEvents = Number.POSITIVE_INFINITY, protocols = undefined } = {}) {
  if (typeof WebSocket === "undefined") throw new Error("collectWs: global WebSocket is unavailable (Node 22+)");
  const events = [];
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = new WebSocket(url, protocols);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      if (error) {
        error.events = events;
        reject(error);
      } else {
        resolve(events);
      }
    };
    const timer = setTimeout(() => finish(new Error(`collectWs: timed out after ${timeoutMs} ms with ${events.length} message(s)`)), timeoutMs);
    socket.addEventListener("message", (message) => {
      const raw = message.data;
      const event = { data: raw, json: undefined };
      if (typeof raw === "string") {
        try {
          event.json = JSON.parse(raw);
        } catch {
          event.json = undefined;
        }
      } else if (raw instanceof ArrayBuffer) {
        event.data = `[binary ${raw.byteLength} bytes]`;
      } else if (Array.isArray(raw)) {
        event.data = `[binary ${raw.reduce((total, chunk) => total + (chunk?.byteLength ?? 0), 0)} bytes]`;
      }
      events.push(event);
      if (events.length >= maxEvents) finish(null);
    });
    socket.addEventListener("close", () => finish(null));
    socket.addEventListener("error", () => finish(new Error(`collectWs: socket error after ${events.length} message(s)`)));
  });
}
