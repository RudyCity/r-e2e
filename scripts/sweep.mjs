#!/usr/bin/env node
// Config-driven browser sweep. Requires `agent-browser` on PATH.
//
//   node scripts/sweep.mjs --base http://127.0.0.1:3000 \
//     --routes .e2e/routes.json --out tmp/shots/sweep.json \
//     --shots tmp/shots --sign-in
//
// Credentials come from E2E_USER and E2E_PASS, never from the route file.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

/**
 * On Windows the PATH entry is a .cmd shim, which CreateProcess cannot start
 * without a shell. Resolve the native binary inside the npm package first, so
 * arguments never pass through a shell.
 */
function resolveBin(bin) {
  if (process.platform !== "win32") return { command: bin, shell: false };
  if (bin.toLowerCase().endsWith(".exe")) return { command: bin, shell: false };
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const candidates = [];
  for (const dir of (process.env.PATH ?? "").split(";").filter(Boolean)) {
    candidates.push(join(dir, `${bin}.exe`));
    candidates.push(join(dir, "node_modules", bin, "bin", `${bin}-win32-${arch}.exe`));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { command: candidate, shell: false };
  }
  return { command: bin, shell: true };
}

const args = parseArgs(process.argv.slice(2));
const agent = resolveBin(args.bin);

function run(commandArgs, timeout) {
  const result = spawnSync(agent.command, commandArgs, {
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    shell: agent.shell,
  });
  if (result.error) throw new Error(`${args.bin} failed: ${result.error.message}`);
  return { status: result.status, out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim() };
}

function must(commandArgs, timeout) {
  const result = run(commandArgs, timeout);
  if (result.status !== 0) {
    throw new Error(`${args.bin} ${commandArgs.join(" ")} exited ${result.status}: ${result.err || result.out}`);
  }
  return result.out;
}

/**
 * Start the browser daemon with ignored stdio. A daemon that inherits the
 * caller's stdout pipe keeps the pipe open and makes the first captured command
 * hang until the timeout.
 */
function prime(timeout) {
  spawnSync(agent.command, ["open", "about:blank"], {
    stdio: "ignore",
    timeout,
    shell: agent.shell,
  });
}

function substitute(value, vars) {
  return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

function urlOf(timeout) {
  const out = run(["get", "url"], timeout).out;
  const match = out.match(/https?:\/\/[^\s]+/);
  if (match) return match[0];
  return (out.split(/\r?\n/).filter(Boolean).at(-1) ?? "").trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSelector(selector, timeout) {
  const expression = Buffer.from(
    `JSON.stringify(Boolean(document.querySelector(${JSON.stringify(selector)})))`,
    "utf8",
  ).toString("base64");
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const out = run(["eval", "-b", expression], 8000).out;
    if (out.replace(/^"|"$/g, "") === "true") return;
    await sleep(250);
  }
  throw new Error(`selector not found after ${timeout} ms: ${selector}`);
}

const config = JSON.parse(readFileSync(args.routes, "utf8"));
const base = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!base) throw new Error("set --base or baseUrl in the routes file");
const vars = { ...(config.variables ?? {}), ...args.vars };

mkdirSync(args.shots, { recursive: true });
mkdirSync(dirname(args.out), { recursive: true });

const [width, height] = args.viewport.split("x").map(Number);
prime(args.timeout);
// A sweep must start from a known session. Without this, a previous signed-in
// run makes /login redirect to the dashboard and the public pass lies.
if (!args.keepSession) must(["cookies", "clear"], args.timeout);
must(["set", "viewport", String(width), String(height)], args.timeout);

if (args.signIn) {
  const login = config.login;
  if (!login?.path) throw new Error("routes file has no login block");
  const user = process.env.E2E_USER;
  const pass = process.env.E2E_PASS;
  if (!user || !pass) throw new Error("set E2E_USER and E2E_PASS for --sign-in");

  must(["cookies", "clear"], args.timeout);
  must(["open", `${base}${login.path}`], args.timeout);
  run(["wait", "--load", "networkidle"], args.timeout);
  await sleep(300);
  await waitForSelector(login.user ?? "input[name=username]", Math.min(args.timeout, 20000));
  must(["click", login.user ?? "input[name=username]"], args.timeout);
  must(["keyboard", "type", user], args.timeout);
  must(["click", login.pass ?? "input[type=password]"], args.timeout);
  must(["keyboard", "type", pass], args.timeout);
  must(["press", "Enter"], args.timeout);
  await sleep(Number(login.settleMs ?? 2500));
  const landed = urlOf(args.timeout);
  if (landed.includes(login.path.split("?")[0])) {
    throw new Error(`sign-in did not leave ${login.path}; still at ${landed}`);
  }
  console.log(`signed in, now at ${landed}`);
}

const results = [];
for (const route of config.routes ?? []) {
  const path = substitute(route.path, vars);
  const target = `${base}${path}`;
  const marker = route.marker ?? "h1";
  must(["open", target], args.timeout);

  let current = "";
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await sleep(300);
    current = urlOf(args.timeout);
    if (current.split("?")[0] === target.split("?")[0]) break;
  }

  run(["wait", "--load", "networkidle"], args.timeout);
  await sleep(250);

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
  const encoded = Buffer.from(expression, "utf8").toString("base64");
  const raw = must(["eval", "-b", encoded], args.timeout);
  let measure = null;
  try {
    let text = raw.trim();
    if (text.startsWith('"')) text = JSON.parse(text);
    measure = JSON.parse(text);
  } catch {
    measure = null;
  }

  const errors = run(["errors", "--clear"], args.timeout);
  const screenshot = join(args.shots, `${route.name}.png`);
  run(["screenshot", screenshot], args.timeout);

  const redirected = !measure || measure.path !== path.split("?")[0];
  const passed =
    Boolean(measure) &&
    !redirected &&
    measure.marker === true &&
    measure.overflow <= 0 &&
    measure.imgNoAlt === 0 &&
    measure.unnamedControls === 0 &&
    String(measure.lang ?? "").length > 0 &&
    errors.out.length === 0;

  results.push({
    name: route.name,
    path,
    marker,
    finalUrl: current,
    redirected,
    ...measure,
    errors: errors.out,
    pass: passed,
    screenshot,
  });
  console.log(
    `${passed ? "PASS" : "FAIL"}  ${route.name}  redirected=${redirected} marker=${measure?.marker ?? "?"} overflow=${measure?.overflow ?? "?"} imgNoAlt=${measure?.imgNoAlt ?? "?"} unnamed=${measure?.unnamedControls ?? "?"} lang=${measure?.lang ? "ok" : "missing"} errors=${errors.out.length}`,
  );
}

// Compare with a previous sweep so a release gate catches a route that used to
// pass, a new console error, a new overflow, or a new unnamed control.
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
