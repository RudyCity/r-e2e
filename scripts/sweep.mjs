#!/usr/bin/env node
// Config-driven browser sweep. Requires `agent-browser` on PATH.
//
//   node scripts/sweep.mjs --base http://127.0.0.1:3000 \
//     --routes .e2e/routes.json --out tmp/shots/sweep.json \
//     --shots tmp/shots --sign-in
//
// Credentials come from E2E_USER and E2E_PASS, never from the route file.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAgent } from "./lib/agent.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    routes: ".e2e/routes.json",
    out: "tmp/shots/sweep.json",
    shots: "tmp/shots",
    signIn: false,
    keepSession: false,
    viewport: "1440x900",
    baseline: "",
    bin: "agent-browser",
    vars: {},
    timeout: 60000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--routes") args.routes = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--shots") args.shots = next();
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--baseline") args.baseline = next();
    else if (arg === "--bin") args.bin = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--keep-session") args.keepSession = true;
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/sweep.mjs --base URL [--routes file] [--out file] [--shots dir] [--sign-in] [--keep-session] [--viewport 1440x900] [--baseline previous.json] [--var name=value] [--bin agent-browser] [--timeout ms]",
      );
      process.exit(0);
    }
  }
  return args;
}

function substitute(value, vars) {
  return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

function networkSummary(requests) {
  const summary = { total: requests.length, clientErrors: 0, serverErrors: 0, networkErrors: 0 };
  for (const request of requests) {
    const status = Number(request.status ?? request.response?.status ?? 0);
    if (status >= 500) summary.serverErrors += 1;
    else if (status >= 400) summary.clientErrors += 1;
    else if (status === 0 || request.failureText || request.failed) summary.networkErrors += 1;
  }
  return summary;
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.routes, "utf8"));
const base = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!base) throw new Error("set --base or baseUrl in the routes file");
const vars = { ...(config.variables ?? {}), ...args.vars };
const agent = createAgent({ bin: args.bin, timeout: args.timeout });

mkdirSync(args.shots, { recursive: true });
mkdirSync(dirname(args.out), { recursive: true });

const [width, height] = args.viewport.split("x").map(Number);
agent.prime();
if (!args.keepSession) agent.cookiesClear();
agent.setViewport(width, height);

if (args.signIn) {
  const login = config.login;
  if (!login?.path) throw new Error("routes file has no login block");
  const landed = await agent.signIn({
    baseUrl: base,
    path: login.path,
    userSelector: login.user ?? "input[name=username]",
    passSelector: login.pass ?? "input[type=password]",
    userValue: process.env.E2E_USER,
    passValue: process.env.E2E_PASS,
    settleMs: Number(login.settleMs ?? 2500),
  });
  console.log(`signed in, now at ${landed}`);
}

const results = [];
for (const route of config.routes ?? []) {
  const path = substitute(route.path, vars);
  const target = `${base}${path}`;
  const marker = route.marker ?? "h1";
  agent.networkClear();
  agent.open(target);

  let current = "";
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await agent.sleep(300);
    current = agent.url();
    if (current.split("?")[0] === target.split("?")[0]) break;
  }

  agent.run(["wait", "--load", "networkidle"]);
  await agent.sleep(250);

  const expression = `JSON.stringify({
    path: location.pathname,
    h1: (document.querySelector("h1") || {}).innerText || null,
    marker: Boolean(document.querySelector(${JSON.stringify(marker)})),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    imgNoAlt: Array.from(document.querySelectorAll("img")).filter(function (image) { return !image.hasAttribute("alt") }).length,
    lang: (document.documentElement.lang || "").trim(),
    h1Count: document.querySelectorAll("h1").length,
    unnamedControls: Array.from(document.querySelectorAll("button,a[href],input,select,textarea")).filter(function (element) {
      var name = (element.getAttribute("aria-label") || element.getAttribute("title") || element.getAttribute("alt") || element.innerText || "").trim();
      if (!name && element.labels && element.labels.length) name = "label";
      return !name;
    }).length,
    duplicateIds: (function () {
      var seen = {}, duplicates = 0;
      Array.from(document.querySelectorAll("[id]")).forEach(function (element) {
        if (seen[element.id]) duplicates += 1;
        seen[element.id] = 1;
      });
      return duplicates;
    })(),
    smallTargets: Array.from(document.querySelectorAll("button,a[href]")).filter(function (element) {
      var rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && (rect.width < 44 || rect.height < 44);
    }).length
  })`;
  let measure = null;
  try {
    measure = agent.evalJson(expression);
  } catch {
    measure = null;
  }

  const errors = agent.errors();
  const network = networkSummary(agent.networkRequests());
  const screenshot = join(args.shots, `${route.name}.png`);
  const redactSelectors = [...(config.redact ?? []), ...(route.redact ?? [])];
  if (redactSelectors.length > 0) agent.redact(redactSelectors);
  agent.screenshot(screenshot);

  const redirected = !measure || measure.path !== path.split("?")[0];
  const passed =
    Boolean(measure) &&
    !redirected &&
    measure.marker === true &&
    measure.overflow <= 0 &&
    measure.imgNoAlt === 0 &&
    measure.unnamedControls === 0 &&
    String(measure.lang ?? "").length > 0 &&
    errors.length === 0 &&
    network.serverErrors === 0 &&
    network.networkErrors === 0;

  results.push({
    name: route.name,
    path,
    marker,
    finalUrl: current,
    redirected,
    ...measure,
    network,
    redacted: redactSelectors,
    errors,
    pass: passed,
    screenshot,
  });
  console.log(
    `${passed ? "PASS" : "FAIL"}  ${route.name}  redirected=${redirected} marker=${measure?.marker ?? "?"} overflow=${measure?.overflow ?? "?"} unnamed=${measure?.unnamedControls ?? "?"} 5xx=${network.serverErrors} neterr=${network.networkErrors} errors=${errors.length}`,
  );
}

// Compare with a previous sweep so a release gate catches a route that used to
// pass, a new console error, a new overflow, or a new failed request.
const regressions = [];
if (args.baseline) {
  const baseline = JSON.parse(readFileSync(args.baseline, "utf8"));
  const old = new Map((baseline.routes ?? []).map((route) => [route.name, route]));
  const currentNames = new Set(results.map((route) => route.name));
  for (const route of results) {
    const previous = old.get(route.name);
    if (!previous) continue;
    const reasons = [];
    if (previous.pass && !route.pass) reasons.push("failed");
    if (String(route.errors ?? "").length > String(previous.errors ?? "").length) reasons.push("new console error");
    if (Number(previous.overflow ?? 0) <= 0 && Number(route.overflow ?? 0) > 0) reasons.push("new overflow");
    if (Number(route.unnamedControls ?? 0) > Number(previous.unnamedControls ?? 0)) reasons.push("new unnamed control");
    if (Number(route.network?.serverErrors ?? 0) > Number(previous.network?.serverErrors ?? 0)) reasons.push("new 5xx");
    if (Number(route.network?.networkErrors ?? 0) > Number(previous.network?.networkErrors ?? 0)) reasons.push("new network error");
    if (reasons.length > 0) regressions.push({ name: route.name, reasons, before: previous, after: route });
  }
  for (const name of old.keys()) {
    if (!currentNames.has(name)) regressions.push({ name, reasons: ["route removed"] });
  }
}

const failed = results.filter((row) => !row.pass);
const payload = {
  generatedAt: new Date().toISOString(),
  base,
  viewport: args.viewport,
  signedIn: args.signIn,
  baseline: args.baseline || null,
  totals: {
    routes: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    regressions: regressions.length,
  },
  routes: results,
  regressions: regressions.map((entry) => ({
    name: entry.name,
    reasons: entry.reasons,
    beforePass: entry.before?.pass ?? null,
    afterPass: entry.after?.pass ?? null,
  })),
};
writeFileSync(args.out, JSON.stringify(payload, null, 2));
console.log(`\n${payload.totals.passed}/${payload.totals.routes} routes passed`);
if (regressions.length > 0) {
  for (const entry of regressions) console.log(`REGRESSION  ${entry.name}: ${entry.reasons.join(", ")}`);
}
console.log(`evidence: ${args.out}`);
if (failed.length > 0 || regressions.length > 0) process.exit(1);
