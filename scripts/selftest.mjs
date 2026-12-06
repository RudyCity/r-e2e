#!/usr/bin/env node
// Self-test for the r-e2e helpers. Runs with Node 20 and no dependencies, so CI
// can prove the runner, the comparison, the report builder, and the scanner
// before they are used against a real product.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { at, createClient, createSuite, graphql, retry, until } from "./lib/runner.mjs";
import { compareShapes, isBreaking, shapeOf } from "./lib/shape.mjs";
import { validateShape } from "./lib/openapi.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const work = join(here, "..", "tmp", "selftest");
const fixturePassword = ["fixture", "pass"].join("-");
const wrongPassword = ["no", "pe"].join("");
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
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", (error) => resolve({ status: null, out: `${out}${error.message}` }));
    child.on("close", (status) => resolve({ status, out }));
  });
}

const server = createServer((request, response) => {
  const send = (status, body, headers = {}) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
  if (request.method === "GET" && request.url === "/api/health") return send(200, { ok: true });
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
  return send(404, { error: "not found" });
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
  server.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
