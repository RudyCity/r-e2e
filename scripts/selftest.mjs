#!/usr/bin/env node
// Self-test for the r-e2e helpers. Runs with Node 22 and no dependencies, so CI
// can prove the runner, the comparison, the report builder, and the scanner
// before they are used against a real product.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { at, collectPages, collectSse, collectWs, concurrent, createClient, createSuite, graphql, retry, until } from "./lib/runner.mjs";
import { compareShapes, isBreaking, shapeOf, shapeOfMany } from "./lib/shape.mjs";
import { changedTiles, decodePng, diffPng, encodePng } from "./lib/png.mjs";
import { validateShape } from "./lib/openapi.mjs";
import { apiRequestEvidence, summarizeNetwork } from "./lib/network.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const work = join(here, "..", "tmp", "selftest");
const fixturePassword = ["fixture", "pass"].join("-");
const wrongPassword = ["no", "pe"].join("");
const apiEvidence = apiRequestEvidence(
  [
    { url: "http://127.0.0.1:3000/api/items?token=secret", method: "POST", status: 201, type: "Fetch", postData: JSON.stringify({ name: "private value" }), headers: { "x-e2e-correlation-id": "flow-42", authorization: "Bearer hidden" } },
    { url: "http://127.0.0.1:3000/api/items?search=x", method: "GET", status: 0, type: "Fetch", failureText: "net::ERR_ABORTED" },
    { url: "http://127.0.0.1:3000/api/items", request: { method: "GET" }, status: 503, resourceType: "XHR", failure: "server error" },
    { url: "http://127.0.0.1:3000/image.png", status: 200, type: "Image" },
    { url: "https://third-party.example/api", method: "GET", status: 200, type: "Fetch" },
  ],
  "http://127.0.0.1:3000",
);
if (
  apiEvidence.length !== 3 ||
  apiEvidence[0].path !== "/api/items" ||
  apiEvidence[0].status !== 201 ||
  apiEvidence[0].bodyKeys.join(",") !== "name" ||
  apiEvidence[0].queryKeys.join(",") !== "token" ||
  apiEvidence[0].correlationId !== "flow-42" ||
  apiEvidence[1].pending !== true ||
  apiEvidence[2].failure !== "server error" ||
  JSON.stringify(apiEvidence).includes("secret") ||
  JSON.stringify(apiEvidence).includes("private value") ||
  JSON.stringify(apiEvidence).includes("Bearer hidden")
) {
  throw new Error(`UI API request evidence contract failed: ${JSON.stringify(apiEvidence)}`);
}
console.log("PASS  UI API evidence records same-origin Fetch/XHR without query values");
const splitOriginEvidence = apiRequestEvidence(
  [
    { url: "http://127.0.0.1:3001/api/items?token=secret", method: "GET", status: 200, type: "Fetch" },
    { url: "http://127.0.0.1:3002/api/items", method: "GET", status: 200, type: "Fetch" },
    { url: "https://third-party.example/api/items", method: "GET", status: 200, type: "XHR" },
  ],
  "http://127.0.0.1:3000",
  ["http://127.0.0.1:3001"],
);
if (
  splitOriginEvidence.length !== 1 ||
  splitOriginEvidence[0].path !== "/api/items" ||
  JSON.stringify(splitOriginEvidence).includes("secret")
) {
  throw new Error(`explicit API-origin allowlist contract failed: ${JSON.stringify(splitOriginEvidence)}`);
}
let rejectedApiOrigin = false;
try {
  apiRequestEvidence([], "http://127.0.0.1:3000", ["http://127.0.0.1:3001/api"]);
} catch (error) {
  rejectedApiOrigin = error instanceof TypeError;
}
if (!rejectedApiOrigin) throw new Error("API origin allowlist accepted a path instead of an exact origin");
console.log("PASS  explicit API origins are captured by exact allowlist only");
const networkCounts = summarizeNetwork([
  { status: 0, failure: "net::ERR_ABORTED" },
  { status: 0, failure: "net::ERR_CONNECTION_RESET" },
  { status: 404 },
  { status: 503 },
]);
if (networkCounts.pending !== 1 || networkCounts.networkErrors !== 1 || networkCounts.clientErrors !== 1 || networkCounts.serverErrors !== 1) {
  throw new Error(`network classification contract failed: ${JSON.stringify(networkCounts)}`);
}
console.log("PASS  cancelled fetches are pending, distinct from network failures");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${label}${detail === undefined ? "" : ` -> ${JSON.stringify(detail).slice(0, 300)}`}`);
  }
}

function node(args) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30000 });
  return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}` };
}

/** Async spawn so the fixture server in this process can answer while it runs. */
function nodeAsync(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    const done = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, out });
    };
    // A hung child must fail its check, not hang the whole self-test (CI
    // would sit in this step until the job timeout).
    const timer = setTimeout(() => {
      child.kill();
      done(null);
      out += "\n[killed after 90s timeout]";
    }, 90000);
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", (error) => {
      out += error.message;
      done(null);
    });
    child.on("close", (status) => done(status));
  });
}

const server = createServer((request, response) => {
  const send = (status, body, headers = {}) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
  if (request.method === "GET" && request.url === "/api/health") return send(200, { ok: true });
  if (request.method === "GET" && request.url === "/api/correlation") {
    return send(200, { correlationId: request.headers["x-e2e-correlation-id"] ?? null });
  }
  if (request.method === "POST" && request.url === "/api/auth/login") {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}");
      if (body.password !== fixturePassword) return send(401, { error: "bad credentials" });
      return send(200, { user: { id: 1, name: "Fixture" } }, { "set-cookie": "sid=1; Path=/; HttpOnly" });
    });
    return;
  }
  if (request.method === "GET" && request.url === "/api/session") {
    return request.headers.cookie?.includes("sid=1") ? send(200, { user: { id: 1 } }) : send(200, { user: null });
  }
  if (request.method === "GET" && request.url === "/api/items") return send(200, { items: [{ id: 1 }, { id: 2 }] });
  if (request.method === "POST" && request.url === "/api/items") return send(201, { id: 3 });
  if (request.method === "POST" && request.url === "/api/graphql") return send(200, { data: { ok: true } });
  if (request.method === "GET" && request.url === "/api/error") return send(500, { error: "boom" });
  if (request.method === "GET" && request.url.startsWith("/api/things")) {
    const url = new URL(request.url, "http://fixture");
    const page = Number(url.searchParams.get("page") ?? 1);
    const limit = Number(url.searchParams.get("limit") ?? 3);
    const all = [1, 2, 3, 4, 5, 6, 7].map((id) => ({ id }));
    return send(200, { items: all.slice((page - 1) * limit, page * limit), total: all.length });
  }
  if (request.method === "GET" && request.url === "/api/events") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(': ping\n\nevent: tick\ndata: {"n":1}\n\ndata: plain\n\n');
    return;
  }
  if (request.method === "GET" && (request.url === "/secure" || request.url === "/bad-cookie")) {
    const cookie = request.url === "/secure" ? "sid=abc; Path=/; HttpOnly; SameSite=Lax" : "bare=abc; Path=/";
    response.writeHead(200, {
      "content-type": "application/json",
      "content-security-policy": "default-src 'self'",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(), microphone=()",
      "set-cookie": cookie,
    });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  return send(404, { error: "not found" });
});

// Minimal WebSocket echo of two fixed frames, just enough to prove the
// collectWs helper against a real socket: handshake plus unfragmented text.
function wsTextFrame(text) {
  const payload = Buffer.from(text);
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}
const upgradedSockets = new Set();
server.on("upgrade", (request, socket) => {
  socket.on("error", () => {});
  if (request.url !== "/api/ws" || !request.headers["sec-websocket-key"]) {
    socket.destroy();
    return;
  }
  upgradedSockets.add(socket);
  socket.on("close", () => upgradedSockets.delete(socket));
  // Consume the client's close frame and end our side; without this the
  // upgraded socket stays ref'd after the checks pass and the process
  // never drains its event loop on Linux.
  socket.on("data", () => socket.end());
  socket.on("end", () => socket.end());
  const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write([
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "",
    "",
  ].join("\r\n"));
  socket.write(wsTextFrame(JSON.stringify({ hello: 1 })));
  socket.write(wsTextFrame("plain"));
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  const suite = createSuite({ name: "selftest", outFile: join(work, "evidence.json") });
  const client = createClient({ baseUrl });

  suite.area("fixture");
  suite.status("health answers", await client.call("GET", "/api/health"), 200);

  const anonymous = createClient({ baseUrl });
  suite.check("anonymous has no user", (await anonymous.call("GET", "/api/session")).body?.user === null);

  suite.status("wrong password is rejected", await createClient({ baseUrl }).call("POST", "/api/auth/login", { body: { password: wrongPassword } }), 401);

  const login = await client.call("POST", "/api/auth/login", { body: { password: fixturePassword } });
  suite.status("login succeeds", login, 200);
  suite.check("cookie jar is populated", client.cookie.includes("sid=1"), client.cookie);

  const session = await client.call("GET", "/api/session");
  suite.check("session is authenticated", at(session.body, "user.id") === 1, session.body);
  suite.statusOneOf("missing route is one of the expected statuses", await client.call("GET", "/api/missing"), [404]);

  const items = await client.call("GET", "/api/items");
  suite.check("list has two rows", at(items.body, "items.length") === 2, items.body);
  suite.status("create returns 201", await client.call("POST", "/api/items", { body: { name: "x" } }), 201);

  const gql = await graphql(client, "/api/graphql", "query { ok }");
  suite.check("graphql helper returns data", gql.status === 200 && at(gql.body, "data.ok") === true, gql.body);

  const polled = await until(() => (Date.now() > 0 ? "ready" : null), { timeout: 2000, interval: 20 });
  suite.check("until returns the value", polled === "ready");

  let tries = 0;
  const retried = await retry(
    () => {
      tries += 1;
      if (tries < 2) throw new Error("transient");
      return "ok";
    },
    { attempts: 2, delay: 10 },
  );
  suite.check("retry recovers on the second attempt", retried === "ok" && tries === 2);

  // Pagination: the walk must collect every row once, and a duplicate id
  // across pages must be reported, not hidden by the total.
  const walked = await collectPages(client, "/api/things", { pageSize: 3 });
  suite.check("pagination collects all seven rows", walked.items.length === 7 && walked.declaredTotal === 7, walked);
  suite.check("pagination reports no duplicates on a clean list", walked.duplicates.length === 0 && walked.complete, walked.duplicates);
  const stubPages = { 1: [{ id: 1 }, { id: 2 }], 2: [{ id: 2 }, { id: 3 }], 3: [] };
  const stubClient = {
    async call(_method, path) {
      const page = Number(new URL(path, "http://stub").searchParams.get("page") ?? 1);
      return { status: 200, body: { items: stubPages[page] ?? [], total: 3 } };
    },
  };
  const overlapping = await collectPages(stubClient, "/api/things", { pageSize: 2 });
  suite.check("pagination names a row repeated across pages", overlapping.duplicates.length === 1 && overlapping.duplicates[0] === 2, overlapping.duplicates);

  // Concurrency: every slot reports its own outcome.
  const settled = await concurrent([
    async () => 1,
    async () => {
      throw new Error("loser");
    },
  ]);
  suite.check("concurrent returns per-slot outcomes", settled[0].status === "fulfilled" && settled[0].value === 1 && settled[1].status === "rejected", settled.map((entry) => entry.status));

  // Invariants: parts must sum to the whole, and bad input fails closed.
  const invariantSuite = createSuite({ name: "invariant", outFile: join(work, "invariant.json") });
  invariantSuite.invariant("line items add to the order total", [10, 20, 12], 42);
  invariantSuite.invariant("a mismatch is caught", [10, 20], 99);
  invariantSuite.invariant("a non-number part fails closed", [10, "x"], 10);
  const invariantSummary = invariantSuite.summary();
  check("invariant passes a true sum and fails a false one", invariantSummary.passed === 1 && invariantSummary.failed === 2, invariantSummary);
  const taggedSuite = createSuite({ name: "semantic-tags", outFile: join(work, "semantic-tags.json") });
  taggedSuite.action("tenant", "create", "tenant created", true);
  taggedSuite.feature("tenant-onboarding", "tenant setup persists and is available", true);
  taggedSuite.rule("billing", "billing total is correct", true);
  taggedSuite.probe("race", "only one concurrent write wins", true);
  const tagged = taggedSuite.write();
  const taggedEvidence = JSON.parse(readFileSync(join(work, "semantic-tags.json"), "utf8"));
  check(
    "suite helpers tag actions, complete feature flows, rules and probes",
    tagged.failed === 0 &&
      taggedEvidence.checks[0].tags.includes("write") &&
      taggedEvidence.checks[1].tags.includes("feature:tenant-onboarding") &&
      taggedEvidence.checks[2].tags.includes("rule:billing") &&
      taggedEvidence.checks[3].tags.includes("probe:race"),
    taggedEvidence.checks.map((entry) => entry.tags),
  );
  const completedFlowSuite = createSuite({ name: "flow-complete", outFile: join(work, "flow-complete.json") });
  const completedFlow = completedFlowSuite.flow("order-create", ["open-form", "submit", "reload-and-verify"]);
  const correlated = await client.call("GET", "/api/correlation", { correlationId: completedFlow.correlationId });
  check("flow correlation id reaches the service request header", correlated.body?.correlationId === completedFlow.correlationId, correlated.body);
  completedFlow.begin("open-form");
  completedFlow.step("open-form", true);
  completedFlow.step("submit", true);
  completedFlow.step("reload-and-verify", true);
  completedFlow.complete("order is persisted and visible", true);
  completedFlowSuite.write();
  const completedFlowEvidence = JSON.parse(readFileSync(join(work, "flow-complete.json"), "utf8"));
  check(
    "flow journal records ordered steps through a verified terminal state",
    completedFlowEvidence.flows[0].status === "completed" &&
      completedFlowEvidence.flows[0].steps.every((step) => step.status === "passed") &&
      /^[0-9a-f-]{36}$/i.test(completedFlowEvidence.flows[0].correlationId) &&
      completedFlowEvidence.checks.some((entry) => entry.tags?.includes("feature:order-create")),
    completedFlowEvidence.flows[0],
  );
  const interruptedFlowSuite = createSuite({ name: "flow-interrupted", outFile: join(work, "flow-interrupted.json") });
  const interruptedFlow = interruptedFlowSuite.flow("order-create", ["open-form", "submit", "reload-and-verify"]);
  interruptedFlow.step("open-form", true);
  const interruptedJournal = JSON.parse(readFileSync(join(work, "flow-interrupted.json.flows.json"), "utf8"));
  writeFileSync(join(work, "flow-interrupted-evidence.json"), JSON.stringify({ checks: [], flows: interruptedJournal.flows }));
  writeFileSync(join(work, "flow-coverage.json"), JSON.stringify({
    requireFlowCompletion: true,
    features: { "order-create": 1 },
  }));
  const unfinishedFlowCoverage = node([
    join(here, "check-coverage.mjs"),
    "--evidence", join(work, "flow-interrupted-evidence.json"),
    "--coverage", join(work, "flow-coverage.json"),
    "--flows", join(work, "flow-interrupted.json.flows.json"),
  ]);
  check(
    "flow coverage fails closed when an interrupted journey has not reached its terminal step",
    unfinishedFlowCoverage.status === 1 && unfinishedFlowCoverage.out.includes('flow ended as "running" at "open-form"'),
    unfinishedFlowCoverage.out.slice(-300),
  );
  interruptedJournal.flows[0].lastProgressAt = new Date(Date.now() - 5000).toISOString();
  writeFileSync(join(work, "flow-interrupted.json.flows.json"), JSON.stringify(interruptedJournal));
  const staleFlowCoverage = node([
    join(here, "check-coverage.mjs"),
    "--evidence", join(work, "flow-interrupted-evidence.json"),
    "--coverage", join(work, "flow-coverage.json"),
    "--flows", join(work, "flow-interrupted.json.flows.json"),
    "--stale-after-ms", "1000",
  ]);
  check("flow watchdog distinguishes a stale running flow from a recent unfinished flow", staleFlowCoverage.status === 1 && staleFlowCoverage.out.includes("flow stalled") && staleFlowCoverage.out.includes("no progress for at least 1000 ms"), staleFlowCoverage.out.slice(-300));
  const timedFlowSuite = createSuite({ name: "flow-timeout", outFile: join(work, "flow-timeout.json") });
  const timedFlow = timedFlowSuite.flow("payment-confirm", ["wait-for-confirmation"]);
  let timedOut = false;
  let cooperativelyAborted = false;
  try {
    await timedFlow.runStep("wait-for-confirmation", ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        cooperativelyAborted = true;
        reject(new Error("operation aborted"));
      }, { once: true });
    }), { timeoutMs: 10, heartbeatMs: 100 });
  } catch (error) {
    timedOut = /timed out after 10 ms/.test(error.message);
  }
  const timedJournal = JSON.parse(readFileSync(join(work, "flow-timeout.json.flows.json"), "utf8"));
  check("flow runStep times out hung work, aborts cooperatively, and persists failure", timedOut && cooperativelyAborted && timedJournal.flows[0].status === "failed", timedJournal.flows[0]);

  // Real-time: a stream and a socket, collected without a browser.
  const events = await collectSse(`${baseUrl}/api/events`);
  check("collectSse parses named events and json data", events.length === 2 && events[0].event === "tick" && events[0].json?.n === 1 && events[1].data === "plain", events);
  const messages = await collectWs(`${baseUrl.replace("http", "ws")}/api/ws`, { maxEvents: 2, timeoutMs: 5000 });
  check("collectWs collects socket messages", messages.length === 2 && messages[0].json?.hello === 1 && messages[1].data === "plain", messages);

  suite.skip("a check that needs an external service", "fixture does not provide it");
  suite.observe("row count observed", 2);

  const result = suite.write();
  check("suite reports its passes", result.passed >= 10 && result.failed === 0, result);
  const evidence = JSON.parse(readFileSync(join(work, "evidence.json"), "utf8"));
  check("evidence contains skip and observe entries", evidence.checks.some((row) => row.skipped) && evidence.checks.some((row) => row.observed !== undefined));

  // ---------------------------------------------------------- compare-runs
  const before = {
    checks: [
      { area: "a", label: "one", pass: true },
      { area: "a", label: "two", pass: false },
    ],
    areas: [{ area: "a", pass: 1, total: 2 }],
    performance: { list: { medianMs: 10, p95Ms: 12, maxMs: 14 } },
  };
  const after = {
    checks: [
      { area: "a", label: "one", pass: false },
      { area: "a", label: "two", pass: true },
    ],
    areas: [{ area: "a", pass: 1, total: 2 }],
    performance: { list: { medianMs: 20, p95Ms: 25, maxMs: 30 } },
  };
  writeFileSync(join(work, "before.json"), JSON.stringify(before));
  writeFileSync(join(work, "after.json"), JSON.stringify(after));
  const regression = node([join(here, "compare-runs.mjs"), "--before", join(work, "before.json"), "--after", join(work, "after.json")]);
  check("compare fails on a regression", regression.status === 1 && regression.out.includes("REGRESSION"), regression.out.slice(0, 300));

  writeFileSync(join(work, "after-green.json"), JSON.stringify(before));
  const green = node([join(here, "compare-runs.mjs"), "--before", join(work, "before.json"), "--after", join(work, "after-green.json")]);
  check("compare passes when nothing regressed", green.status === 0, green.out.slice(0, 200));

  // --------------------------------------------------------- build-report
  const shots = join(work, "shots");
  mkdirSync(shots, { recursive: true });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  writeFileSync(join(shots, "01-home.png"), png);
  const scenario = {
    product: "Selftest product",
    method: ["Fixture server", "No external network"],
    scenario: [{ label: "Fixture", value: "local" }],
    findings: [{ id: "F-01", title: "Example finding", severity: "Low", status: "Fixed" }],
    verification: [{ check: "Selftest", command: "node scripts/selftest.mjs", result: "pass" }],
    recommendations: ["Keep the fixture green."],
  };
  writeFileSync(join(work, "scenario.json"), JSON.stringify(scenario));
  const report = node([
    join(here, "build-report.mjs"),
    "--evidence",
    join(work, "evidence.json"),
    "--scenario",
    join(work, "scenario.json"),
    "--screenshots",
    shots,
    "--out-md",
    join(work, "report.md"),
    "--out-html",
    join(work, "report.html"),
  ]);
  check("build-report exits 0", report.status === 0, report.out.slice(0, 300));
  const markdown = readFileSync(join(work, "report.md"), "utf8");
  const html = readFileSync(join(work, "report.html"), "utf8");
  check("markdown has the area table and gallery", markdown.includes("## 4. Results per area") && markdown.includes("![home]"), markdown.slice(0, 200));
  check("html embeds the screenshot", html.includes("<img") && html.includes("01-home.png"));

  // ------------------------------------------------------------- shapes
  const shape = shapeOf({ id: 1, tags: ["a", "b"], nested: { ok: true } });
  check("shape keeps structure and drops values", shape.type === "object" && shape.keys.id.type === "number" && shape.keys.tags.type === "array");
  const oldShape = { shapes: { item: { type: "object", keys: { id: { type: "number" }, name: { type: "string" } } } } };
  const newShape = { shapes: { item: { type: "object", keys: { id: { type: "string" }, name: { type: "string" }, extra: { type: "boolean" } } } } };
  const changes = compareShapes(oldShape, newShape);
  check("shape comparison finds a type change", changes.some((change) => change.path === "item.id" && change.kind === "type" && isBreaking(change)));
  check("shape comparison reports an addition as non-breaking", changes.some((change) => change.path === "item.extra" && !isBreaking(change)));
  const mergedShape = shapeOfMany([{ id: 1, winner: 2 }, { id: 2, winner: null }]);
  check("multi-sample shape marks a null sample as nullable", mergedShape.keys.winner.nullable === true && mergedShape.keys.id.type === "number", mergedShape);

  // ---------------------------------------------------------------- png
  const width = 4;
  const height = 3;
  const pixels = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    pixels[index * 4] = 255;
    pixels[index * 4 + 1] = 0;
    pixels[index * 4 + 2] = 0;
    pixels[index * 4 + 3] = 255;
  }
  const encoded = encodePng({ width, height, data: pixels });
  const decoded = decodePng(encoded);
  check("png round-trips through encode and decode", decoded.width === width && decoded.height === height && decoded.data.equals(pixels));
  const sameDiff = diffPng(decoded, decoded, {});
  check("png diff of identical images is zero", sameDiff.percent === 0, sameDiff.percent);
  const altered = Buffer.from(pixels);
  altered[0] = 0;
  altered[1] = 255;
  const changedDiff = diffPng(decoded, { width, height, data: altered }, {});
  check("png diff counts a changed pixel", changedDiff.changed === 1, changedDiff.changed);
  const maskedDiff = diffPng(decoded, { width, height, data: altered }, { maskRects: [{ x: 0, y: 0, w: 1, h: 1 }] });
  check("png diff ignores a masked rectangle", maskedDiff.changed === 0 && maskedDiff.total === width * height - 1, maskedDiff);

  const movingA = encodePng({ width: 80, height: 40, data: Buffer.alloc(80 * 40 * 4, 255) });
  const movingData = Buffer.alloc(80 * 40 * 4, 255);
  for (let y = 0; y < 5; y += 1) {
    for (let x = 0; x < 5; x += 1) {
      const offset = (y * 80 + x) * 4;
      movingData[offset] = 0;
      movingData[offset + 1] = 0;
      movingData[offset + 2] = 0;
    }
  }
  const movingB = encodePng({ width: 80, height: 40, data: movingData });
  const tiles = changedTiles(decodePng(movingA), decodePng(movingB), { tolerance: 12, tile: 20 });
  check("auto-mask tiles cover only the moving corner", tiles.length === 1 && tiles[0].x === 0 && tiles[0].y === 0, tiles);

  const manifest = {
    baseUrl,
    login: { path: "/api/auth/login", body: { password: { env: "FIXTURE_PASS" } } },
    requests: [
      { name: "health", path: "/api/health" },
      { name: "items", path: "/api/items" },
    ],
  };
  writeFileSync(join(work, "shapes.json"), JSON.stringify(manifest));
  process.env.FIXTURE_PASS = fixturePassword;
  const snapshot = await nodeAsync([join(here, "snapshot-shape.mjs"), "--manifest", join(work, "shapes.json"), "--out", join(work, "shapes-out.json")]);
  check("snapshot-shape exits 0", snapshot.status === 0, snapshot.out.slice(0, 300));
  const same = await nodeAsync([
    join(here, "snapshot-shape.mjs"),
    "--manifest",
    join(work, "shapes.json"),
    "--out",
    join(work, "shapes-out.json"),
    "--compare",
    join(work, "shapes-out.json"),
  ]);
  check("snapshot comparison passes when nothing changed", same.status === 0, same.out.slice(0, 200));

  // ------------------------------------------------------------ budgets
  writeFileSync(
    join(work, "perf.json"),
    JSON.stringify({ performance: { "GET /api/items": { path: "/api/items", medianMs: 10, p95Ms: 20, maxMs: 30, samples: 15 } } }),
  );
  writeFileSync(join(work, "budgets-fail.json"), JSON.stringify({ default: { p95Ms: 100 }, endpoints: { "/api/items": { p95Ms: 15 } } }));
  writeFileSync(join(work, "budgets-pass.json"), JSON.stringify({ default: { p95Ms: 100 }, endpoints: { "/api/items": { p95Ms: 50 } } }));
  const budgetFail = node([join(here, "check-budgets.mjs"), "--evidence", join(work, "perf.json"), "--budgets", join(work, "budgets-fail.json")]);
  check("budgets fail on a breach", budgetFail.status === 1 && budgetFail.out.includes("BREACH"), budgetFail.out.slice(0, 200));
  const budgetPass = node([join(here, "check-budgets.mjs"), "--evidence", join(work, "perf.json"), "--budgets", join(work, "budgets-pass.json")]);
  check("budgets pass under the limit", budgetPass.status === 0, budgetPass.out.slice(0, 200));
  writeFileSync(join(work, "perf-audit.json"), JSON.stringify({
    performance: {
      "GET /api/items": { path: "/api/items", medianMs: 100, p95Ms: 600, maxMs: 1200, samples: 20 },
    },
  }));
  writeFileSync(join(work, "perf-audit-ui.json"), JSON.stringify({
    routes: [{
      name: "items",
      path: "/items",
      navigationTiming: { responseStartMs: 1200, domInteractiveMs: 2400, domContentLoadedMs: 3600, loadEventMs: 5600 },
      resourceAudit: { count: 2, transferSize: 1_200_000, largest: [{ path: "/assets/app.js", transferSize: 650_000 }], slowest: [{ path: "/assets/app.js", durationMs: 1100 }] },
    }],
  }));
  writeFileSync(join(work, "perf-audit-scaled.json"), JSON.stringify({
    performance: { "GET /api/items": { medianMs: 200, p95Ms: 1200, maxMs: 1500, samples: 20 } },
  }));
  const performanceAudit = node([
    join(here, "performance-audit.mjs"),
    "--evidence", join(work, "perf-audit.json"),
    "--ui", join(work, "perf-audit-ui.json"),
    "--scaled", join(work, "perf-audit-scaled.json"),
    "--out", join(work, "performance-audit-out.json"),
  ]);
  const performanceAuditEvidence = JSON.parse(readFileSync(join(work, "performance-audit-out.json"), "utf8"));
  check(
    "performance audit ranks endpoint and UI bottleneck signals from measured evidence",
    performanceAudit.status === 0 &&
      performanceAuditEvidence.endpoints[0].flags.includes("high-tail-variance") &&
      performanceAuditEvidence.endpoints[0].flags.includes("dataset-growth-regression") &&
      performanceAuditEvidence.routes[0].flags.includes("slow-load-event") &&
      performanceAuditEvidence.routes[0].flags.includes("large-resource") &&
      performanceAuditEvidence.routes[0].flags.includes("slow-resource"),
    performanceAudit.out.slice(-300),
  );

  // ------------------------------------------------------------- openapi
  const spec = {
    openapi: "3.0.0",
    paths: {
      "/api/items": {
        get: {
          responses: {
            200: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["items"],
                    properties: {
                      items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Item: {
          type: "object",
          required: ["id", "name"],
          properties: { id: { type: "integer" }, name: { type: "string" } },
        },
      },
    },
  };
  const validShape = { type: "object", keys: { items: { type: "array", items: { type: "object", keys: { id: { type: "number" }, name: { type: "string" } } } } } };
  const invalidShape = { type: "object", keys: { items: { type: "array", items: { type: "object", keys: { id: { type: "number" } } } } } };
  const validErrors = validateShape(spec, spec.paths["/api/items"].get.responses[200].content["application/json"].schema, validShape);
  const invalidErrors = validateShape(spec, spec.paths["/api/items"].get.responses[200].content["application/json"].schema, invalidShape);
  check("openapi accepts a matching shape", validErrors.length === 0, validErrors);
  check("openapi reports a missing required field", invalidErrors.some((error) => error.kind === "required"), invalidErrors);

  // ----------------------------------------------------------- stability
  const flakyScript = join(work, "flaky.mjs");
  writeFileSync(
    flakyScript,
    `import { mkdirSync, writeFileSync } from "node:fs"; import { dirname } from "node:path";
     const index = Number(process.env.E2E_RUN_INDEX ?? 0);
     const target = process.argv[2].replace("{i}", String(index));
     mkdirSync(dirname(target), { recursive: true });
     writeFileSync(target, JSON.stringify({ checks: [
       { area: "a", label: "toggle", pass: index % 2 === 0 },
       { area: "a", label: "always", pass: true }
     ] }));`,
  );
  const flakyRun = node([
    join(here, "stability.mjs"),
    "--repeat",
    "3",
    "--evidence",
    join(work, "stability", "run-{i}.json"),
    "--out",
    join(work, "stability.json"),
    "--",
    process.execPath,
    flakyScript,
    join(work, "stability", "run-{i}.json"),
  ]);
  check("stability detects a flaky check", flakyRun.status === 1 && flakyRun.out.includes("FLAKY"), flakyRun.out.slice(0, 300));

  const hookScript = join(work, "hook.mjs");
  writeFileSync(hookScript, `import { appendFileSync } from "node:fs"; appendFileSync(process.argv[2], process.env.E2E_RUN_INDEX + "\\n");`);
  const exitScript = join(work, "exit.mjs");
  writeFileSync(exitScript, `process.exit(Number(process.argv[2] ?? 0));`);
  const stableScript = join(work, "stable.mjs");
  writeFileSync(stableScript, `process.exit(0);`);
  const hookLog = join(work, "hooks.txt");
  const hooked = node([
    join(here, "stability.mjs"),
    "--repeat",
    "3",
    "--before",
    `"${process.execPath}" "${hookScript}" "${hookLog}"`,
    "--out",
    join(work, "stability-hooks.json"),
    "--",
    process.execPath,
    stableScript,
  ]);
  const hookLines = existsSync(hookLog) ? readFileSync(hookLog, "utf8").trim().split(/\r?\n/).filter(Boolean) : [];
  check("stability runs the before hook for every repeat", hooked.status === 0 && hookLines.length === 3, { status: hooked.status, hookLines });
  const badHook = node([
    join(here, "stability.mjs"),
    "--repeat",
    "1",
    "--before",
    `"${process.execPath}" "${join(work, "exit.mjs")}" 2`,
    "--out",
    join(work, "stability-badhook.json"),
    "--",
    process.execPath,
    stableScript,
  ]);
  check("stability fails when a reset hook fails", badHook.status === 1, badHook.out.slice(0, 200));

  // ---------------------------------------------------------------- run
  const evidenceScript = join(work, "make-evidence.mjs");
  writeFileSync(
    evidenceScript,
    `import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2], JSON.stringify({ totals: { checks: 2, failed: Number(process.argv[3]) } }));`,
  );
  writeFileSync(
    join(work, "run-fail.json"),
    JSON.stringify({
      steps: [
        { name: "good", command: `"${process.execPath}" "${evidenceScript}" "${join(work, "run-evidence.json")}" 0`, evidence: join(work, "run-evidence.json"), expect: { "totals.failed": 0 } },
        { name: "bad", command: `"${process.execPath}" "${evidenceScript}" "${join(work, "run-evidence.json")}" 1`, evidence: join(work, "run-evidence.json"), expect: { "totals.failed": 0 } },
        { name: "never", command: `"${process.execPath}" "${join(work, "exit.mjs")}" 0` },
      ],
    }),
  );
  const runFail = node([join(here, "run.mjs"), "--config", join(work, "run-fail.json"), "--out", join(work, "run-manifest.json")]);
  check("run fails on an evidence expectation", runFail.status === 1 && runFail.out.includes("totals.failed"), runFail.out.slice(-300));
  const runManifest = JSON.parse(readFileSync(join(work, "run-manifest.json"), "utf8"));
  check("run records the manifest and stops early", runManifest.steps.length === 2 && runManifest.steps[1].problems.length > 0, runManifest.steps.map((step) => step.name));

  writeFileSync(
    join(work, "run-allow.json"),
    JSON.stringify({
      steps: [
        { name: "optional", command: `"${process.execPath}" "${join(work, "exit.mjs")}" 3`, allowFailure: true },
        { name: "after", command: `"${process.execPath}" "${join(work, "exit.mjs")}" 0` },
      ],
    }),
  );
  const runAllow = node([join(here, "run.mjs"), "--config", join(work, "run-allow.json"), "--out", join(work, "run-allow-manifest.json")]);
  check("run continues past an allowFailure step", runAllow.status === 0, runAllow.out.slice(-200));

  // -------------------------------------------------------------- freeze
  const freezeRoot = join(work, "freeze-root");
  mkdirSync(join(freezeRoot, "tree"), { recursive: true });
  mkdirSync(join(freezeRoot, "shots", "nested"), { recursive: true });
  mkdirSync(join(freezeRoot, "empty-shots"), { recursive: true });
  writeFileSync(join(freezeRoot, "tree", "a.txt"), "one");
  writeFileSync(join(freezeRoot, "freeze-config.json"), JSON.stringify({ include: ["tree"], exclude: [] }));
  const freezeRun = (extra) => node([join(here, "freeze.mjs"), "--root", freezeRoot, "--config", join(freezeRoot, "freeze-config.json"), ...extra]);
  freezeRun(["--out", join(freezeRoot, "freeze.json")]);
  writeFileSync(join(freezeRoot, "tree", "a.txt"), "two");
  const selfCompare = freezeRun(["--compare", join(freezeRoot, "freeze.json"), "--out", join(freezeRoot, "freeze.json"), "--fail-on-change"]);
  check("freeze compares with the manifest taken earlier, not the file it just wrote", selfCompare.status === 1 && selfCompare.out.includes("MODIFIED"), selfCompare.out.slice(0, 300));
  freezeRun(["--out", join(freezeRoot, "freeze2.json")]);
  const frozenAt2 = Date.parse(JSON.parse(readFileSync(join(freezeRoot, "freeze2.json"), "utf8")).generatedAt);
  writeFileSync(join(freezeRoot, "shots", "old.png"), "x");
  const oldShot = new Date(frozenAt2 - 60000);
  utimesSync(join(freezeRoot, "shots", "old.png"), oldShot, oldShot);
  writeFileSync(join(freezeRoot, "shots", "nested", "fresh.png"), "x");
  const freezeGallery = freezeRun(["--compare", join(freezeRoot, "freeze2.json"), "--out", join(freezeRoot, "freeze3.json"), "--shots", join(freezeRoot, "shots")]);
  check("freeze flags only shots older than the compared freeze, recursively", freezeGallery.status === 1 && freezeGallery.out.includes("STALE") && freezeGallery.out.includes("old.png") && !freezeGallery.out.includes("fresh.png"), freezeGallery.out.slice(0, 400));
  const emptyGallery = freezeRun(["--compare", join(freezeRoot, "freeze2.json"), "--out", join(freezeRoot, "freeze4.json"), "--shots", join(freezeRoot, "empty-shots")]);
  check("freeze fails an empty gallery", emptyGallery.status === 1 && emptyGallery.out.includes("no images"), emptyGallery.out.slice(0, 300));
  const emptyAllowed = freezeRun(["--compare", join(freezeRoot, "freeze2.json"), "--out", join(freezeRoot, "freeze5.json"), "--shots", join(freezeRoot, "empty-shots"), "--allow-empty-shots"]);
  check("freeze allows an empty gallery only when asked", emptyAllowed.status === 0, emptyAllowed.out.slice(0, 300));

  // ------------------------------------------------------------- gallery
  const galleryRoot = join(work, "gallery-check");
  mkdirSync(join(galleryRoot, "shots", "nested"), { recursive: true });
  mkdirSync(join(galleryRoot, "fresh"), { recursive: true });
  mkdirSync(join(galleryRoot, "empty"), { recursive: true });
  const galleryFrozenAt = Date.now() - 3600000;
  writeFileSync(join(galleryRoot, "freeze.json"), JSON.stringify({ generatedAt: new Date(galleryFrozenAt).toISOString(), treeHash: "abc123", fileCount: 2 }));
  writeFileSync(join(galleryRoot, "shots", "nested", "stale.png"), "x");
  const staleShot = new Date(galleryFrozenAt - 3600000);
  utimesSync(join(galleryRoot, "shots", "nested", "stale.png"), staleShot, staleShot);
  writeFileSync(join(galleryRoot, "fresh", "fresh.png"), "x");
  const galleryRun = (extra) => node([join(here, "check-gallery.mjs"), "--freeze", join(galleryRoot, "freeze.json"), ...extra]);
  const staleGallery = galleryRun(["--shots", join(galleryRoot, "shots")]);
  check("check-gallery rejects a nested stale screenshot", staleGallery.status === 1 && staleGallery.out.includes("nested/stale.png"), staleGallery.out.slice(0, 300));
  const shortGallery = galleryRun(["--shots", join(galleryRoot, "fresh"), "--min-count", "9"]);
  check("check-gallery rejects a gallery below the minimum count", shortGallery.status === 1 && shortGallery.out.includes("below the minimum"), shortGallery.out.slice(0, 300));
  const freshGallery = galleryRun(["--shots", join(galleryRoot, "fresh")]);
  check("check-gallery passes a fresh gallery", freshGallery.status === 0 && freshGallery.out.includes("PASS"), freshGallery.out.slice(0, 300));
  const emptyCheck = galleryRun(["--shots", join(galleryRoot, "empty")]);
  check("check-gallery fails an empty gallery by default", emptyCheck.status === 1, emptyCheck.out.slice(0, 200));
  const emptyCheckOk = galleryRun(["--shots", join(galleryRoot, "empty"), "--allow-empty"]);
  check("check-gallery allows an empty gallery only when asked", emptyCheckOk.status === 0, emptyCheckOk.out.slice(0, 200));

  // ------------------------------------------------------ UI/API coverage
  const uiApiUi = {
    routes: [
      { name: "items", network: { apiRequests: [
        { method: "GET", path: "/api/items", status: 200 },
        { method: "GET", path: "/api/items", status: 0, pending: true },
        { method: "POST", path: "/api/items", status: 201, bodyKeys: ["name"] },
      ] } },
      { name: "item-detail", network: { apiRequests: [
        { method: "GET", path: "/api/items/42", status: 200 },
      ] } },
    ],
  };
  const uiApiMatrix = {
    checks: [
      { label: "items list is readable", pass: true },
      { label: "item is created", pass: true },
      { label: "item can be read back", pass: true },
      { label: "item name is accepted", pass: true },
      { label: "item name is rejected when invalid", pass: true },
      { label: "item name boundary is enforced", pass: true },
      { label: "item id is valid", pass: true },
      { label: "item id is rejected when invalid", pass: true },
      { label: "item id boundary is enforced", pass: true },
    ],
  };
  const uiApiContract = {
    endpoints: [
      { name: "list items", method: "GET", path: "/api/items", expectedStatuses: [200], uiRoutes: ["items"], matrixChecks: ["items list is readable"] },
      { name: "create item", method: "POST", path: "/api/items", expectedStatuses: [201], uiRoutes: ["items"], matrixChecks: ["item is created"], parameterChecks: [{ in: "body", name: "name", cases: [
        { kind: "valid", matrixChecks: ["item name is accepted"] },
        { kind: "invalid", matrixChecks: ["item name is rejected when invalid"] },
        { kind: "boundary", matrixChecks: ["item name boundary is enforced"] },
      ] }] },
      { name: "read item", method: "GET", path: "/api/items/{id}", expectedStatuses: [200], uiRoutes: ["item-detail"], matrixChecks: ["item can be read back"], parameterChecks: [{ in: "path", name: "id", cases: [
        { kind: "valid", matrixChecks: ["item id is valid"] },
        { kind: "invalid", matrixChecks: ["item id is rejected when invalid"] },
        { kind: "boundary", matrixChecks: ["item id boundary is enforced"] },
      ] }] },
    ],
  };
  const uiApiSpec = {
    openapi: "3.0.0",
    paths: {
      "/api/items": {
        get: { operationId: "listItems" },
        post: {
          operationId: "createItem",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" } } } } } },
        },
      },
      "/api/items/{id}": {
        parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
        get: { operationId: "readItem" },
      },
    },
  };
  for (const [name, value] of Object.entries({
    "ui-api-ui.json": uiApiUi,
    "ui-api-matrix.json": uiApiMatrix,
    "ui-api-contract.json": uiApiContract,
    "ui-api-spec.json": uiApiSpec,
  })) {
    writeFileSync(join(work, name), JSON.stringify(value));
  }
  const uiApiArgs = [
    join(here, "check-ui-api.mjs"),
    "--ui", join(work, "ui-api-ui.json"),
    "--matrix", join(work, "ui-api-matrix.json"),
    "--contract", join(work, "ui-api-contract.json"),
    "--spec", join(work, "ui-api-spec.json"),
    "--out", join(work, "ui-api-evidence.json"),
  ];
  const uiApiPass = node(uiApiArgs);
  check("UI/API gate accepts observed endpoints with passing matrix assertions and path parameters", uiApiPass.status === 0 && uiApiPass.out.includes("0 UI/API coverage violation"), uiApiPass.out.slice(-300));
  writeFileSync(join(work, "ui-api-ui.json"), JSON.stringify({
    ...uiApiUi,
    routes: uiApiUi.routes.map((route) => route.name === "items"
      ? { ...route, network: { ...route.network, apiRequests: route.network.apiRequests.map((request) => request.method === "POST" ? { ...request, bodyKeys: [] } : request) } }
      : route),
  }));
  const uiApiMissingField = node(uiApiArgs);
  check("UI/API gate catches a UI request missing a required body field name without storing values", uiApiMissingField.status === 1 && uiApiMissingField.out.includes("body:name was never observed by name"), uiApiMissingField.out.slice(-300));
  writeFileSync(join(work, "ui-api-ui.json"), JSON.stringify(uiApiUi));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({
    endpoints: uiApiContract.endpoints.map((endpoint) => endpoint.name === "read item" ? { ...endpoint, parameterChecks: [] } : endpoint),
  }));
  const uiApiMissingParameter = node(uiApiArgs);
  check("UI/API gate rejects an OpenAPI parameter without explicit matrix coverage", uiApiMissingParameter.status === 1 && uiApiMissingParameter.out.includes('OpenAPI parameter "path:id" has no parameterChecks entry'), uiApiMissingParameter.out.slice(-300));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify(uiApiContract));
  writeFileSync(join(work, "ui-api-ui.json"), JSON.stringify({
    routes: [{ name: "items", network: { apiRequests: [{ method: "GET", path: "/api/items", status: 0, pending: true }] } }],
  }));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({ endpoints: [uiApiContract.endpoints[0]] }));
  const uiApiPendingOnly = node(uiApiArgs);
  check("UI/API gate rejects a route with only pending requests", uiApiPendingOnly.status === 1 && uiApiPendingOnly.out.includes("only produced pending requests"), uiApiPendingOnly.out.slice(-250));
  writeFileSync(join(work, "ui-api-ui.json"), JSON.stringify(uiApiUi));
  writeFileSync(join(work, "ui-api-spec.json"), JSON.stringify({
    ...uiApiSpec,
    paths: { ...uiApiSpec.paths, "/api/items/{id}": { ...uiApiSpec.paths["/api/items/{id}"], delete: { operationId: "deleteItem" } } },
  }));
  const uiApiSpecMissing = node(uiApiArgs);
  check("UI/API gate rejects an OpenAPI operation missing from the required contract", uiApiSpecMissing.status === 1 && uiApiSpecMissing.out.includes('operation "deleteItem" is not declared'), uiApiSpecMissing.out.slice(-300));
  writeFileSync(join(work, "ui-api-ui.json"), JSON.stringify(uiApiUi));
  writeFileSync(join(work, "ui-api-matrix.json"), JSON.stringify({
    checks: [...uiApiMatrix.checks, { label: "item is deleted", pass: true }],
  }));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({
    endpoints: [...uiApiContract.endpoints, {
      name: "delete item",
      method: "DELETE",
      path: "/api/items/{id}",
      expectedStatuses: [204],
      uiRoutes: [],
      matrixChecks: ["item is deleted"],
      parameterChecks: [{ in: "path", name: "id", cases: [
        { kind: "valid", matrixChecks: ["item id is valid"] },
        { kind: "invalid", matrixChecks: ["item id is rejected when invalid"] },
        { kind: "boundary", matrixChecks: ["item id boundary is enforced"] },
      ] }],
    }],
  }));
  const uiApiSpecComplete = node(uiApiArgs);
  check("UI/API gate accepts full OpenAPI coverage including explicitly non-UI operations", uiApiSpecComplete.status === 0 && uiApiSpecComplete.out.includes("0 UI/API coverage violation"), uiApiSpecComplete.out.slice(-300));
  writeFileSync(join(work, "ui-api-spec.json"), JSON.stringify(uiApiSpec));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({
    endpoints: [...uiApiContract.endpoints, {
      name: "not in OpenAPI",
      method: "DELETE",
      path: "/api/items/{id}",
      expectedStatuses: [204],
      uiRoutes: [],
      matrixChecks: ["item is deleted"],
    }],
  }));
  const uiApiExtraContract = node(uiApiArgs);
  check("UI/API gate rejects a contract endpoint absent from OpenAPI", uiApiExtraContract.status === 1 && uiApiExtraContract.out.includes("declared endpoint is not an OpenAPI operation"), uiApiExtraContract.out.slice(-250));
  writeFileSync(join(work, "ui-api-spec.json"), JSON.stringify({
    ...uiApiSpec,
    paths: { ...uiApiSpec.paths, "/api/items/{id}": { get: { operationId: "readItem" } } },
  }));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({
    endpoints: [uiApiContract.endpoints[0], {
      ...uiApiContract.endpoints[1],
      uiRoutes: ["item-detail"],
      matrixChecks: ["missing matrix assertion"],
    }],
  }));
  const uiApiMissing = node(uiApiArgs);
  check("UI/API gate fails when the declared UI route or matrix assertion is missing", uiApiMissing.status === 1 && uiApiMissing.out.includes("not observed from UI route") && uiApiMissing.out.includes("is missing"), uiApiMissing.out.slice(-350));
  writeFileSync(join(work, "ui-api-matrix.json"), JSON.stringify({
    checks: [
      { label: "items list is readable", pass: false },
      { label: "item is created", pass: true },
      { label: "item can be read back", pass: true },
    ],
  }));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({ endpoints: [uiApiContract.endpoints[0]] }));
  const uiApiFailedMatrix = node(uiApiArgs);
  check("UI/API gate rejects a failed matrix assertion", uiApiFailedMatrix.status === 1 && uiApiFailedMatrix.out.includes("did not pass"), uiApiFailedMatrix.out.slice(-250));
  writeFileSync(join(work, "ui-api-matrix.json"), JSON.stringify(uiApiMatrix));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({
    endpoints: [{ ...uiApiContract.endpoints[0], expectedStatuses: [204] }],
  }));
  const uiApiStatus = node(uiApiArgs);
  check("UI/API gate fails when an observed endpoint status differs from its contract", uiApiStatus.status === 1 && uiApiStatus.out.includes("expected 204"), uiApiStatus.out.slice(-250));
  writeFileSync(join(work, "ui-api-ui.json"), JSON.stringify({
    routes: [{ name: "items", network: { apiRequests: [
      { method: "GET", path: "/api/items", status: 200 },
      { method: "GET", path: "/api/items", status: 500 },
    ] } }],
  }));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({ endpoints: [uiApiContract.endpoints[0]] }));
  const uiApiMixedStatus = node(uiApiArgs);
  check("UI/API gate rejects an unexpected status even when another request passed", uiApiMixedStatus.status === 1 && uiApiMixedStatus.out.includes("returned status(es) 200, 500"), uiApiMixedStatus.out.slice(-250));
  writeFileSync(join(work, "ui-api-ui.json"), JSON.stringify(uiApiUi));
  writeFileSync(join(work, "ui-api-matrix.json"), JSON.stringify({
    checks: [...uiApiMatrix.checks, { label: "items list is readable", pass: false }],
  }));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({ endpoints: [uiApiContract.endpoints[0]] }));
  const uiApiDuplicateLabel = node(uiApiArgs);
  check("UI/API gate requires every matching matrix assertion label to pass", uiApiDuplicateLabel.status === 1 && uiApiDuplicateLabel.out.includes("for every matching check"), uiApiDuplicateLabel.out.slice(-250));
  writeFileSync(join(work, "ui-api-matrix.json"), JSON.stringify(uiApiMatrix));
  writeFileSync(join(work, "ui-api-spec.json"), JSON.stringify({
    ...uiApiSpec,
    webhooks: { itemChanged: { post: { operationId: "itemChanged" } } },
  }));
  const uiApiWebhookSpec = node(uiApiArgs);
  check("UI/API gate refuses OpenAPI webhooks that it does not enumerate", uiApiWebhookSpec.status === 1 && uiApiWebhookSpec.out.includes("webhooks are not path operations"), uiApiWebhookSpec.out.slice(-250));
  writeFileSync(join(work, "ui-api-spec.json"), JSON.stringify({
    ...uiApiSpec,
    paths: {
      ...uiApiSpec.paths,
      "/api/items": {
        ...uiApiSpec.paths["/api/items"],
        get: {
          ...uiApiSpec.paths["/api/items"].get,
          callbacks: {
            onDone: {
              "{$request.body#/callbackUrl}": { post: { operationId: "done" } },
            },
          },
        },
      },
    },
  }));
  const uiApiCallbackSpec = node(uiApiArgs);
  check("UI/API gate refuses callbacks that it does not enumerate", uiApiCallbackSpec.status === 1 && uiApiCallbackSpec.out.includes("callbacks under GET /api/items are not path operations"), uiApiCallbackSpec.out.slice(-250));
  writeFileSync(join(work, "ui-api-spec.json"), JSON.stringify(uiApiSpec));
  writeFileSync(join(work, "ui-api-ui.json"), JSON.stringify({
    routes: [...uiApiUi.routes, {
      name: "items",
      network: { apiRequests: [{ method: "PATCH", path: "/api/items/42", status: 200 }] },
    }],
  }));
  writeFileSync(join(work, "ui-api-contract.json"), JSON.stringify({
    endpoints: [...uiApiContract.endpoints, {
      name: "unvisited API",
      method: "DELETE",
      path: "/api/items/{id}",
      expectedStatuses: [204],
      uiRoutes: ["items"],
      matrixChecks: ["item is deleted"],
    }],
  }));
  const uiApiUnvisited = node(uiApiArgs);
  check("UI/API gate fails on unobserved required and undeclared observed endpoints", uiApiUnvisited.status === 1 && uiApiUnvisited.out.includes("not observed from UI route") && uiApiUnvisited.out.includes("observed from UI route") && uiApiUnvisited.out.includes("not declared"), uiApiUnvisited.out.slice(-400));

  // -------------------------------------------------- product capabilities
  const capabilityInventory = {
    modules: [{
      id: "catalog",
      name: "Product catalogue",
      uiRoutes: ["products", "product-edit"],
      capabilities: ["manage-products"],
    }],
    capabilities: [{
      id: "manage-products",
      module: "catalog",
      intent: "Operators can manage products",
      source: { type: "user-story", reference: "US-42: operators manage the product catalogue" },
      role: "operator",
      actions: [
        { name: "list", uiRoutes: ["products"], endpoint: "GET /api/products", matrixChecks: ["products listed"] },
        { name: "create", uiRoutes: ["products"], endpoint: "POST /api/products", matrixChecks: ["product created"] },
        { name: "update", uiRoutes: ["product-edit"], endpoint: "PATCH /api/products/{id}", matrixChecks: ["product updated"] },
        { name: "delete", uiRoutes: ["products"], endpoint: "DELETE /api/products/{id}", matrixChecks: ["product deleted"] },
      ],
    }],
  };
  const capabilityUi = { routes: [
    { name: "products", network: { apiRequests: [
      { method: "GET", path: "/api/products", status: 200 },
      { method: "POST", path: "/api/products", status: 201 },
      { method: "DELETE", path: "/api/products/42", status: 204 },
    ] } },
    { name: "product-edit", network: { apiRequests: [{ method: "PATCH", path: "/api/products/42", status: 200 }] } },
  ] };
  const capabilityMatrix = { checks: ["products listed", "product created", "product updated", "product deleted"].map((label) => ({ label, pass: true })) };
  const capabilityApi = { endpoints: [
    { method: "GET", path: "/api/products", uiRoutes: ["products"], observed: [{ route: "products", method: "GET", path: "/api/products" }], violations: [] },
    { method: "POST", path: "/api/products", uiRoutes: ["products"], observed: [{ route: "products", method: "POST", path: "/api/products" }], violations: [] },
    { method: "PATCH", path: "/api/products/{id}", uiRoutes: ["product-edit"], observed: [{ route: "product-edit", method: "PATCH", path: "/api/products/42" }], violations: [] },
    { method: "DELETE", path: "/api/products/{id}", uiRoutes: ["products"], observed: [{ route: "products", method: "DELETE", path: "/api/products/42" }], violations: [] },
  ] };
  for (const [name, value] of Object.entries({
    "capabilities.json": capabilityInventory,
    "capability-ui.json": capabilityUi,
    "capability-matrix.json": capabilityMatrix,
    "capability-api.json": capabilityApi,
  })) writeFileSync(join(work, name), JSON.stringify(value));
  const capabilityArgs = [
    join(here, "check-capabilities.mjs"),
    "--inventory", join(work, "capabilities.json"),
    "--ui", join(work, "capability-ui.json"),
    "--matrix", join(work, "capability-matrix.json"),
    "--api", join(work, "capability-api.json"),
    "--out", join(work, "capability-gaps.json"),
  ];
  const capabilityPass = node(capabilityArgs);
  const capabilityPassEvidence = JSON.parse(readFileSync(join(work, "capability-gaps.json"), "utf8"));
  check("capability gate proves and groups CRUD actions by module", capabilityPass.status === 0 && capabilityPass.out.includes("4/4 capability actions proven") && capabilityPassEvidence.modules[0].id === "catalog" && capabilityPassEvidence.modules[0].passedActions === 4, capabilityPass.out.slice(-300));
  writeFileSync(join(work, "capabilities.json"), JSON.stringify({
    ...capabilityInventory,
    modules: [{ ...capabilityInventory.modules[0], uiRoutes: [...capabilityInventory.modules[0].uiRoutes, "product-audit"] }],
  }));
  const capabilityModuleGap = node(capabilityArgs);
  check("capability gate reports a missing route within a declared module", capabilityModuleGap.status === 0 && JSON.parse(readFileSync(join(work, "capability-gaps.json"), "utf8")).findings.some((item) => item.module === "catalog" && item.action === "module route"), capabilityModuleGap.out.slice(-350));
  writeFileSync(join(work, "capabilities.json"), JSON.stringify(capabilityInventory));
  writeFileSync(join(work, "capability-api.json"), JSON.stringify({
    endpoints: capabilityApi.endpoints.filter((endpoint) => endpoint.method !== "DELETE"),
  }));
  const capabilityMissingDelete = node(capabilityArgs);
  check("capability gate reports a source-backed missing delete endpoint as a confirmed gap", capabilityMissingDelete.status === 1 && capabilityMissingDelete.out.includes("CONFIRMED GAP  manage-products/delete") && capabilityMissingDelete.out.includes("required API operation DELETE"), capabilityMissingDelete.out.slice(-350));
  writeFileSync(join(work, "capability-discovery-inventory.json"), JSON.stringify({
    capabilities: [{
      id: "read-catalog",
      intent: "Review the read-only product catalogue",
      source: { type: "product-review", reference: "PRD 2.1" },
      actions: [{ name: "list", endpoint: "GET /api/products", uiRoutes: ["products"], matrixChecks: ["products listed"] }],
    }],
  }));
  writeFileSync(join(work, "capability-discovery-api.json"), JSON.stringify({
    endpoints: [{ method: "GET", path: "/api/products", name: "list products", observed: [], violations: [] }],
  }));
  writeFileSync(join(work, "capability-discovery-routes.json"), JSON.stringify({
    routes: [{ name: "products", path: "/products" }, { name: "reports", path: "/reports" }],
  }));
  const capabilityCandidates = node([
    join(here, "discover-capability-candidates.mjs"),
    "--inventory", join(work, "capability-discovery-inventory.json"),
    "--api", join(work, "capability-discovery-api.json"),
    "--routes", join(work, "capability-discovery-routes.json"),
    "--out", join(work, "capability-candidates.json"),
  ]);
  const capabilityCandidatesEvidence = JSON.parse(readFileSync(join(work, "capability-candidates.json"), "utf8"));
  check(
    "capability discovery suggests CRUD siblings as review-only candidates",
    capabilityCandidates.status === 0 &&
      capabilityCandidatesEvidence.candidates.some((item) => item.candidate === "POST /api/products" && item.confidence === "low" && item.decision.includes("read-only")) &&
      capabilityCandidatesEvidence.candidates.some((item) => item.kind === "unmapped-ui-route" && item.candidate === "reports"),
    capabilityCandidates.out.slice(-300),
  );

  // ------------------------------------------------------------- canary
  const canaryPath = join(here, "..", "fixtures", "canary", "check.mjs");
  if (existsSync(canaryPath)) {
    const canary = await nodeAsync([canaryPath]);
    check("canary fixtures prove every gate catches its defect", canary.status === 0 && canary.out.includes("0 failed"), canary.out.slice(-500));
  }

  // --------------------------------------------------------- db integrity
  writeFileSync(
    join(work, "db-checks.json"),
    JSON.stringify({
      checks: [
        { name: "zero", command: `node -e "console.log(0)"`, equals: 0 },
        { name: "five", command: `node -e "console.log(5)"`, max: 0 },
      ],
    }),
  );
  const dbRun = node([join(here, "db-integrity.mjs"), "--checks", join(work, "db-checks.json"), "--out", join(work, "db.json")]);
  check("db integrity fails on an out-of-range value", dbRun.status === 1 && dbRun.out.includes("maximum"), dbRun.out.slice(0, 200));

  // ---------------------------------------------------------- coverage
  const coverageEvidence = {
    totals: { checks: 14, passed: 14, failed: 0 },
    areas: [
      { area: "auth", pass: 4, total: 4 },
      { area: "core", pass: 10, total: 10 },
    ],
    checks: [],
  };
  writeFileSync(join(work, "coverage-evidence.json"), JSON.stringify(coverageEvidence));
  writeFileSync(join(work, "coverage-pass.json"), JSON.stringify({ minTotal: 10, areas: { auth: { min: 4 }, core: { min: 5 } } }));
  const coveragePass = node([join(here, "check-coverage.mjs"), "--evidence", join(work, "coverage-evidence.json"), "--coverage", join(work, "coverage-pass.json")]);
  check("coverage passes when every declared area is present", coveragePass.status === 0, coveragePass.out.slice(0, 300));
  writeFileSync(join(work, "coverage-shrink.json"), JSON.stringify({ minTotal: 20, areas: { auth: { min: 9 }, probes: { min: 3 } } }));
  const coverageShrink = node([join(here, "check-coverage.mjs"), "--evidence", join(work, "coverage-evidence.json"), "--coverage", join(work, "coverage-shrink.json")]);
  check("coverage fails below a minimum and on a missing area", coverageShrink.status === 1 && coverageShrink.out.includes("below") && coverageShrink.out.includes("missing"), coverageShrink.out.slice(0, 300));
  writeFileSync(join(work, "coverage-extra.json"), JSON.stringify({ areas: { auth: { min: 1 } } }));
  const coverageExtra = node([join(here, "check-coverage.mjs"), "--evidence", join(work, "coverage-evidence.json"), "--coverage", join(work, "coverage-extra.json")]);
  check("coverage fails on an undeclared area", coverageExtra.status === 1 && coverageExtra.out.includes("not declared"), coverageExtra.out.slice(0, 300));

  const semanticEvidence = {
    totals: { checks: 6, passed: 6, failed: 0 },
    areas: [{ area: "writes", pass: 4, total: 4 }, { area: "business", pass: 1, total: 1 }, { area: "probes", pass: 1, total: 1 }],
    checks: [
      { area: "writes", label: "tenant created", pass: true, tags: ["write", "entity:tenant", "verb:create"] },
      { area: "writes", label: "tenant edited", pass: true, tags: ["write", "entity:tenant", "verb:edit"] },
      { area: "writes", label: "tenant deleted", pass: true, tags: ["write", "entity:tenant", "verb:delete"] },
      { area: "writes", label: "webhook simulated", pass: true, tags: ["write", "entity:webhook", "verb:simulate"] },
      { area: "business", label: "billing invariant", pass: true, tags: ["business", "rule:billing"] },
      { area: "probes", label: "concurrent write", pass: true, tags: ["probe", "probe:race"] },
    ],
    performance: Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`GET /api/perf-${index}`, { path: `/api/perf-${index}`, samples: 15, p95Ms: 20 }]),
    ),
  };
  writeFileSync(join(work, "semantic-evidence.json"), JSON.stringify(semanticEvidence));
  writeFileSync(join(work, "semantic-coverage.json"), JSON.stringify({
    writeActions: { entities: { tenant: ["create", "edit", "delete"], webhook: ["simulate"], impersonation: ["execute"] } },
    features: { "complete-checkout": 1 },
    businessRules: ["billing", "refund"],
    probes: { race: 1, "rate-limit": 1, destructive: 1 },
    performance: { minEndpoints: 12, minSamples: 15, requireAmplified: true },
  }));
  const semanticCoverage = node([join(here, "check-coverage.mjs"), "--evidence", join(work, "semantic-evidence.json"), "--coverage", join(work, "semantic-coverage.json")]);
  check(
    "semantic coverage rejects missing writes, rules, probes and perf amplification",
    semanticCoverage.status === 1 &&
      semanticCoverage.out.includes("write:impersonation:execute") &&
      semanticCoverage.out.includes("feature:complete-checkout") &&
      semanticCoverage.out.includes("rule:refund") &&
      semanticCoverage.out.includes("probe:destructive") &&
      semanticCoverage.out.includes("(amplified)"),
    semanticCoverage.out.slice(-500),
  );
  const semanticPerf = node([join(here, "check-budgets.mjs"), "--evidence", join(work, "semantic-evidence.json"), "--budgets", join(work, "budgets-pass.json"), "--min-samples", "15", "--min-endpoints", "12"]);
  check("budget gate accepts broad performance evidence with enough samples", semanticPerf.status === 0, semanticPerf.out.slice(-200));
  writeFileSync(join(work, "perf-thin.json"), JSON.stringify({
    performance: { "GET /api/items": { path: "/api/items", medianMs: 10, p95Ms: 20, maxMs: 30, samples: 5 } },
  }));
  const semanticPerfThin = node([join(here, "check-budgets.mjs"), "--evidence", join(work, "perf-thin.json"), "--budgets", join(work, "budgets-pass.json"), "--min-samples", "15", "--min-endpoints", "12"]);
  check("budget gate rejects five-sample and narrow performance evidence", semanticPerfThin.status === 1 && semanticPerfThin.out.includes("sample(s)") && semanticPerfThin.out.includes("endpoint(s) measured"), semanticPerfThin.out.slice(-300));

  const performanceEvidence = { dataset: { label: "baseline", rows: 100 }, performance: semanticEvidence.performance };
  const amplifiedPerformanceEvidence = { dataset: { label: "amplified", rows: 1000 }, performance: semanticEvidence.performance };
  writeFileSync(join(work, "performance-evidence.json"), JSON.stringify(performanceEvidence));
  writeFileSync(join(work, "amplified-performance-evidence.json"), JSON.stringify(amplifiedPerformanceEvidence));
  writeFileSync(join(work, "performance-coverage.json"), JSON.stringify({
    performance: {
      minEndpoints: 12,
      minSamples: 15,
      requireAmplified: true,
      minGrowthFactor: 10,
      scaledEvidence: join(work, "amplified-performance-evidence.json"),
    },
  }));
  const performanceCoverage = node([
    join(here, "check-coverage.mjs"),
    "--evidence", join(work, "performance-evidence.json"),
    "--coverage", join(work, "performance-coverage.json"),
  ]);
  check("performance coverage accepts same benchmarks on a verified 10x dataset", performanceCoverage.status === 0, performanceCoverage.out.slice(-250));

  writeFileSync(join(work, "steps-manifest.json"), JSON.stringify({
    totals: { steps: 2, passed: 1, failed: 1 },
    steps: [
      { name: "typecheck", status: 0, problems: [], startedAt: "2026-01-02T00:00:00.000Z" },
      { name: "build", status: 1, allowFailure: true, problems: [], startedAt: "2026-01-02T00:01:00.000Z" },
    ],
  }));
  writeFileSync(join(work, "steps-freeze.json"), JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z" }));
  const requiredSteps = node([join(here, "check-steps.mjs"), "--manifest", join(work, "steps-manifest.json"), "--require", "typecheck,build,scan", "--freeze", join(work, "steps-freeze.json")]);
  check(
    "required-step gate rejects allowFailure build and skipped steps",
    requiredSteps.status === 1 && requiredSteps.out.includes("allowFailure") && requiredSteps.out.includes("missing from the run manifest"),
    requiredSteps.out.slice(-400),
  );
  writeFileSync(join(work, "steps-green-manifest.json"), JSON.stringify({
    totals: { steps: 2, passed: 2, failed: 0 },
    steps: [
      { name: "typecheck", status: 0, problems: [], startedAt: "2026-01-02T00:00:00.000Z" },
      { name: "build", status: 0, problems: [], startedAt: "2026-01-02T00:01:00.000Z" },
    ],
  }));
  const requiredStepsGreen = node([
    join(here, "check-steps.mjs"),
    "--manifest", join(work, "steps-green-manifest.json"),
    "--require", "typecheck,build",
    "--freeze", join(work, "steps-freeze.json"),
  ]);
  check("required-step gate passes a successful post-freeze build", requiredStepsGreen.status === 0, requiredStepsGreen.out.slice(-250));

  writeFileSync(join(work, "growth-base.json"), JSON.stringify({ performance: { list: { p95Ms: 10 } } }));
  const projection = node([
    join(here, "growth.mjs"),
    "--config", join(work, "growth-projection.json"),
    "--base-evidence", join(work, "growth-base.json"),
    "--endpoint", "list",
    "--require-measured",
    "--out", join(work, "growth-projection-out.json"),
  ]);
  check("growth gate rejects a projection when measured amplification is required", projection.status === 1 && projection.out.includes("amplified evidence is required"), projection.out.slice(-250));

  // -------------------------------------------------- security headers
  // Async spawn: the fixture server lives in this process.
  writeFileSync(join(work, "headers-pass.json"), JSON.stringify({ baseUrl, checks: [{ name: "secure endpoint", path: "/secure" }] }));
  const headersPass = await nodeAsync([join(here, "security-headers.mjs"), "--config", join(work, "headers-pass.json"), "--out", join(work, "headers.json")]);
  check("security headers pass on a hardened response", headersPass.status === 0, headersPass.out.slice(0, 300));
  writeFileSync(join(work, "headers-fail.json"), JSON.stringify({ baseUrl, checks: [{ name: "bare endpoint", path: "/api/items" }] }));
  const headersFail = await nodeAsync([join(here, "security-headers.mjs"), "--config", join(work, "headers-fail.json")]);
  check("security headers fail on a bare response", headersFail.status === 1 && headersFail.out.includes("content-security-policy"), headersFail.out.slice(0, 300));
  writeFileSync(join(work, "headers-cookie.json"), JSON.stringify({ baseUrl, checks: [{ name: "bare cookie", path: "/bad-cookie" }] }));
  const headersCookie = await nodeAsync([join(here, "security-headers.mjs"), "--config", join(work, "headers-cookie.json")]);
  check("security headers fail on an unflagged cookie", headersCookie.status === 1 && headersCookie.out.includes("HttpOnly"), headersCookie.out.slice(0, 300));

  // ---------------------------------------------------------------- init
  const adapterDir = join(work, "adapter");
  const initFirst = node([join(here, "init.mjs"), "--dir", adapterDir]);
  check("init scaffolds the adapter templates", initFirst.status === 0 && existsSync(join(adapterDir, "PROJECT.md")) && existsSync(join(adapterDir, "security-headers.json")) && existsSync(join(adapterDir, "ui-api-coverage.json")) && existsSync(join(adapterDir, "product-capabilities.json")), initFirst.out.slice(0, 300));
  writeFileSync(join(adapterDir, "routes.json"), "hand edited");
  const initSecond = node([join(here, "init.mjs"), "--dir", adapterDir]);
  check("init never overwrites a hand-edited adapter file", initSecond.status === 0 && readFileSync(join(adapterDir, "routes.json"), "utf8") === "hand edited", initSecond.out.slice(0, 200));
  const initForce = node([join(here, "init.mjs"), "--dir", adapterDir, "--force"]);
  const templateRoutes = readFileSync(join(here, "..", "templates", "routes.json"), "utf8");
  check("init --force restores the template", initForce.status === 0 && readFileSync(join(adapterDir, "routes.json"), "utf8") === templateRoutes, initForce.out.slice(0, 200));

  // ----------------------------------------------------------- scanner
  const leakDir = join(work, "leak");
  mkdirSync(leakDir, { recursive: true });
  const fakeToken = ["gh", "p_", "A".repeat(32)].join("");
  const leakLine = ["const pass", 'word = "', "supersecret-value", '";'].join("");
  const tokenLine = ["const tok", 'en = "', fakeToken, '";'].join("");
  writeFileSync(join(leakDir, "leak.txt"), `${leakLine}\n${tokenLine}\n`);
  const leakScan = node([join(here, "scan-sensitive.mjs"), leakDir]);
  check("scanner fails on a literal secret", leakScan.status === 1 && leakScan.out.includes("ERROR"), leakScan.out.slice(0, 300));
  check("scanner masks the value", !leakScan.out.includes(fakeToken) && !leakScan.out.includes("supersecret-value"));
} finally {
  for (const socket of upgradedSockets) socket.destroy();
  server.closeAllConnections?.();
  server.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
