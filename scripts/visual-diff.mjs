#!/usr/bin/env node
// Visual regression: compare the live page with a baseline screenshot.
//
//   node scripts/visual-diff.mjs --base http://127.0.0.1:3000 \
//     --routes .e2e/routes.json --baseline tmp/shots/sweep-before \
//     --out tmp/e2e/visual.json --diff-dir tmp/e2e/diffs --sign-in
//
// The baseline directory is the screenshot directory of a previous sweep, with
// one image per route name. Use the same viewport, theme, data, and redaction
// selectors for the baseline and the current run, or every pixel will differ.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAgent } from "./lib/agent.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    routes: ".e2e/routes.json",
    baseline: "",
    out: "tmp/e2e/visual.json",
    diffDir: "tmp/e2e/diffs",
    maxDiff: 0.5,
    threshold: 0.1,
    viewport: "1440x900",
    signIn: false,
    allowMissing: false,
    bin: "agent-browser",
    timeout: 60000,
    vars: {},
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--routes") args.routes = next();
    else if (arg === "--baseline") args.baseline = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--diff-dir") args.diffDir = next();
    else if (arg === "--max-diff") args.maxDiff = Number(next());
    else if (arg === "--threshold") args.threshold = Number(next());
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--bin") args.bin = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--allow-missing") args.allowMissing = true;
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/visual-diff.mjs --base URL --routes file --baseline dir [--out file] [--diff-dir dir] [--max-diff 0.5] [--threshold 0.1] [--sign-in] [--allow-missing]",
      );
      process.exit(0);
    }
  }
  if (!args.baseline) throw new Error("--baseline is required");
  return args;
}

function substitute(value, vars) {
  return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.routes, "utf8"));
const base = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!base) throw new Error("set --base or baseUrl in the routes file");
const vars = { ...(config.variables ?? {}), ...args.vars };
const agent = createAgent({ bin: args.bin, timeout: args.timeout });
const [width, height] = args.viewport.split("x").map(Number);

mkdirSync(args.diffDir, { recursive: true });
mkdirSync(dirname(args.out), { recursive: true });
agent.prime();
agent.setViewport(width, height);

if (args.signIn) {
  await agent.signIn({
    baseUrl: base,
    path: config.login?.path ?? "/login",
    userSelector: config.login?.user ?? "input[name=username]",
    passSelector: config.login?.pass ?? "input[type=password]",
    userValue: process.env.E2E_USER,
    passValue: process.env.E2E_PASS,
    settleMs: Number(config.login?.settleMs ?? 2500),
  });
}

const results = [];
for (const route of config.routes ?? []) {
  const path = substitute(route.path, vars);
  const baseline = join(args.baseline, `${route.name}.png`);
  if (!existsSync(baseline)) {
    results.push({ name: route.name, path, baseline, status: "missing", pass: args.allowMissing, percent: null });
    console.log(`${args.allowMissing ? "SKIP" : "FAIL"}  ${route.name}  no baseline`);
    continue;
  }

  agent.open(`${base}${path}`);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await agent.sleep(300);
    const current = agent.url();
    if (current.split("?")[0] === `${base}${path}`.split("?")[0]) break;
  }
  agent.run(["wait", "--load", "networkidle"]);
  await agent.sleep(400);

  const output = join(args.diffDir, `${route.name}.png`);
  let diff;
  try {
    diff = agent.diffScreenshot({
      baseline,
      output,
      threshold: args.threshold,
    });
  } catch (error) {
    results.push({ name: route.name, path, baseline, status: "error", pass: false, percent: null, error: error.message });
    console.log(`FAIL  ${route.name}  ${error.message}`);
    continue;
  }

  const percent = diff.percent ?? 0;
  const pass = percent <= args.maxDiff;
  results.push({ name: route.name, path, baseline, status: "checked", pass, percent, output, raw: diff.raw.split(/\r?\n/)[0] });
  console.log(`${pass ? "PASS" : "FAIL"}  ${route.name}  ${percent}% differ (max ${args.maxDiff}%)`);
}

const failed = results.filter((row) => !row.pass);
const payload = {
  generatedAt: new Date().toISOString(),
  base,
  viewport: args.viewport,
  maxDiff: args.maxDiff,
  totals: { routes: results.length, passed: results.length - failed.length, failed: failed.length },
  results,
};
writeFileSync(args.out, JSON.stringify(payload, null, 2));
console.log(`\n${payload.totals.passed}/${payload.totals.routes} visual checks passed`);
console.log(`evidence: ${args.out}`);
if (failed.length > 0) process.exit(1);
