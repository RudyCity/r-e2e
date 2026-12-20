#!/usr/bin/env node
// State audit: force empty, slow, and failing API responses inside the page
// through the DevTools Fetch domain, then prove the screen shows the loading,
// empty, or error state. No proxy process and no real data are needed.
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
import { dirname, join, resolve } from "node:path";
import { launchBrowser, resolveBase } from "./lib/browser.mjs";

function parseArgs(argv) {
  const args = {
    config: ".e2e/states.json",
    base: "",
    out: "tmp/e2e/states.json",
    shots: "",
    signIn: false,
    viewport: "",
    timeout: 60000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--config") args.config = next();
    else if (arg === "--base") args.base = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--shots") args.shots = next();
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/state-audit.mjs --config file [--base URL] [--out file] [--shots dir] [--sign-in] [--viewport 1440x900]");
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.config, "utf8"));
const browserConfig = config.browser ?? {};
const rawBase = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!rawBase) throw new Error("set --base or baseUrl in the config");
const base = await resolveBase(rawBase);
const viewport = args.viewport || browserConfig.viewport || "1440x900";
const [width, height] = viewport.split("x").map(Number);
if (args.shots) mkdirSync(resolve(args.shots), { recursive: true });
mkdirSync(dirname(resolve(args.out)), { recursive: true });

const browser = await launchBrowser({ width, height });
const results = [];
try {
  await browser.emulate({
    width,
    height,
    timezone: browserConfig.timezone || "",
    locale: browserConfig.locale || "",
    colorScheme: browserConfig.colorScheme || "",
    fixedTimeMs: Number(browserConfig.fixedTime ?? 0),
  });

  if (args.signIn) {
    await browser.signIn({
      baseUrl: base,
      path: config.login?.path ?? "/login",
      userSelector: config.login?.user ?? "input[name=username]",
      passSelector: config.login?.pass ?? "input[type=password]",
      submitSelector: config.login?.submit ?? "button[type=submit]",
      userValue: process.env.E2E_USER,
      passValue: process.env.E2E_PASS,
      settleMs: Number(config.login?.settleMs ?? 2500),
    });
  }

  // Session-scoped application state (for example the active Store of the
  // Smart Seller tab) cannot be expressed by a login form. Seed it only when
  // the adapter config declares it, then reload so the SPA reads it.
  const storageEntries = Object.entries(config.storage ?? {});
  if (storageEntries.length > 0) {
    const sets = storageEntries
      .map(([key, value]) => `sessionStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(String(value))});`)
      .join("");
    await browser.evaluateJson(`JSON.stringify((function () { ${sets} return true; })())`);
    await browser.goto(`${base}${config.login?.path ?? "/login"}`, {
      path: config.login?.path ?? "/login",
      settleMs: 500,
      pathTimeoutMs: 6000,
    }).catch(() => undefined);
  }

  for (const state of config.states ?? []) {
    await browser.intercept(state.mock ? [state.mock] : []);
    let measure = null;
    try {
      await browser.goto(`${base}${state.path}`, {
        path: state.path.split("?")[0],
        settleMs: 0,
        pathTimeoutMs: 6000,
      });
      const wait = Number(state.measureAtMs ?? state.settleMs ?? 1800);
      await new Promise((done) => setTimeout(done, wait));
      measure = await browser.evaluateJson(`JSON.stringify({
        path: location.pathname,
        text: (document.body.innerText || "").slice(0, 4000),
        selector: Boolean(document.querySelector(${JSON.stringify(state.expectSelector ?? "__none__")}))
      })`);
    } catch (error) {
      measure = null;
      console.log(`WARN  ${state.name}: ${error.message}`);
    }

    const expected = (state.expectAny ?? (state.expect ? [state.expect] : [])).filter(Boolean);
    const selector = state.expectSelector ?? "";
    const text = String(measure?.text ?? "");
    const textFound = expected.some((value) => text.toLowerCase().includes(String(value).toLowerCase()));
    const selectorFound = Boolean(selector) && measure?.selector === true;
    const found = selector ? selectorFound : textFound;
    const loginRedirect = String(measure?.path ?? "").startsWith((config.login?.path ?? "/login").split("?")[0]);
    const pass = Boolean(measure) && !loginRedirect && expected.length + (selector ? 1 : 0) > 0 && found;

    let screenshot = null;
    if (args.shots) {
      screenshot = resolve(join(args.shots, `${state.name}.png`));
      if (state.redact?.length) await browser.redact(state.redact);
      await browser.screenshot(screenshot).catch(() => undefined);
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

    await browser.clearInterception();
    await new Promise((done) => setTimeout(done, Number(state.cleanupMs ?? 300)));
    await browser.goto(`${base}${state.path}`, { path: state.path.split("?")[0], settleMs: 300, pathTimeoutMs: 4000 }).catch(() => undefined);
  }

  const failed = results.filter((row) => !row.pass);
  const payload = {
    generatedAt: new Date().toISOString(),
    target: base,
    engine: "cdp",
    viewport,
    totals: { states: results.length, passed: results.length - failed.length, failed: failed.length },
    states: results,
  };
  writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2));
  console.log(`\n${payload.totals.passed}/${payload.totals.states} states passed`);
  console.log(`evidence: ${args.out}`);
  if (failed.length > 0) process.exitCode = 1;
} finally {
  await browser.close().catch(() => undefined);
}
// Bun can report an unsettled top-level await when Chrome closes slowly; the
// evidence is already written, so exit explicitly with the gate status.
process.exit(process.exitCode ?? 0);
