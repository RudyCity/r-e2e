#!/usr/bin/env node
// State audit: force empty, slow, and failing API responses through a local
// proxy, then prove the screen shows a loading, empty, or error state.
//
//   node scripts/state-audit.mjs --config .e2e/states.json --out tmp/e2e/states.json --sign-in
//
// Config:
//   {
//     "baseUrl": "http://127.0.0.1:3000",
//     "login": { "path": "/login", "user": "input[name=username]", "pass": "input[type=password]" },
//     "states": [
//       { "name": "list-empty", "path": "/items",
//         "mock": { "regex": "^/api/items(\\?|$)", "body": { "items": [] } },
//         "expectAny": ["No items"] },
//       { "name": "list-error", "path": "/items",
//         "mock": { "regex": "^/api/items(\\?|$)", "status": 500, "body": { "error": "boom" } },
//         "settleMs": 4000, "expectAny": ["could not load"] },
//       { "name": "list-loading", "path": "/items",
//         "mock": { "regex": "^/api/items(\\?|$)", "delayMs": 2500, "body": { "items": [] } },
//         "measureAtMs": 500, "expectSelector": ".r-ui-skeleton" }
//     ]
//   }

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { createAgent } from "./lib/agent.mjs";

function parseArgs(argv) {
  const args = {
    config: ".e2e/states.json",
    base: "",
    out: "tmp/e2e/states.json",
    shots: "",
    signIn: false,
    bin: "agent-browser",
    timeout: 60000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--config") args.config = next();
    else if (arg === "--base") args.base = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--shots") args.shots = next();
    else if (arg === "--bin") args.bin = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/state-audit.mjs --config file [--base URL] [--out file] [--shots dir] [--sign-in]");
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.config, "utf8"));
const target = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!target) throw new Error("set --base or baseUrl in the config");
if (args.shots) mkdirSync(args.shots, { recursive: true });

const here = dirname(fileURLToPath(import.meta.url));
const proxyChild = spawn(process.execPath, [join(here, "proxy-server.mjs"), "--target", target], {
  stdio: ["ignore", "pipe", "inherit"],
});
const base = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("proxy did not start")), 10000);
  const lines = createInterface({ input: proxyChild.stdout });
  lines.on("line", (line) => {
    if (line.startsWith("READY ")) {
      clearTimeout(timer);
      resolve(line.slice("READY ".length).trim());
    }
  });
  proxyChild.on("error", reject);
});

async function setRules(rules) {
  const response = await fetch(`${base}/__r-e2e/rules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules }),
  });
  if (!response.ok) throw new Error(`proxy rejected the rules: ${response.status}`);
}

const agent = createAgent({ bin: args.bin, timeout: args.timeout });
agent.prime();

try {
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
  for (const state of config.states ?? []) {
    await setRules(state.mock ? [state.mock] : []);
    agent.open(`${base}${state.path}`);

    const wait = Number(state.measureAtMs ?? state.settleMs ?? 1800);
    await agent.sleep(wait);
    if (!state.measureAtMs) agent.run(["wait", "--load", "networkidle"]);

    const expected = (state.expectAny ?? [state.expect ?? ""]).filter(Boolean);
    const selector = state.expectSelector ?? "";
    const expression = `JSON.stringify({
      path: location.pathname,
      text: (document.body.innerText || "").slice(0, 4000),
      selector: ${JSON.stringify(selector)} ? Boolean(document.querySelector(${JSON.stringify(selector)})) : false
    })`;
    let measure = null;
    try {
      measure = agent.evalJson(expression);
    } catch {
      measure = null;
    }
    const text = String(measure?.text ?? "");
    const textFound = expected.some((value) => text.toLowerCase().includes(String(value).toLowerCase()));
    const selectorFound = Boolean(selector) && measure?.selector === true;
    const found = selector ? selectorFound : textFound;
    const loginRedirect = String(measure?.path ?? "").startsWith(config.login?.path ?? "/login");
    const pass = Boolean(measure) && !loginRedirect && expected.length + (selector ? 1 : 0) > 0 && found;

    const screenshot = args.shots ? join(args.shots, `${state.name}.png`) : null;
    if (screenshot) {
      if (state.redact?.length) agent.redact(state.redact);
      agent.screenshot(screenshot);
    }
    results.push({
      name: state.name,
      path: state.path,
      expected,
      selector: selector || null,
      found,
      pass,
      finalPath: measure?.path ?? null,
      text: text.replace(/\s+/g, " ").slice(0, 240),
      screenshot,
    });
    console.log(
      `${pass ? "PASS" : "FAIL"}  ${state.name}  ${selector ? `selector ${selector}` : `expected one of ${JSON.stringify(expected)}`}  final=${measure?.path ?? "?"}`,
    );

    await setRules([]);
    await agent.sleep(Number(state.cleanupMs ?? 300));
  }

  const failed = results.filter((row) => !row.pass);
  const payload = {
    generatedAt: new Date().toISOString(),
    target,
    totals: { states: results.length, passed: results.length - failed.length, failed: failed.length },
    states: results,
  };
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(payload, null, 2));
  console.log(`\n${payload.totals.passed}/${payload.totals.states} states passed`);
  console.log(`evidence: ${args.out}`);
  if (failed.length > 0) process.exitCode = 1;
} finally {
  proxyChild.kill("SIGTERM");
}
