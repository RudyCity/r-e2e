#!/usr/bin/env node
// Permission matrix: visit every route as every role and compare the observed
// access with the expectation declared in the routes file. Chrome is launched
// by this script and driven over the DevTools protocol.
//
//   node scripts/permission-matrix.mjs --base http://127.0.0.1:3000 \
//     --routes .e2e/routes.json --roles admin,operator,pengesahan,anonymous \
//     --out tmp/e2e/permissions.json
//
// Credentials come from the environment variables named per role. The route
// file declares a default per role and may override it per route:
//
//   "roles": {
//     "admin":    { "userEnv": "E2E_ADMIN_USER", "passEnv": "E2E_ADMIN_PASS", "default": "allow" },
//     "operator": { "userEnv": "E2E_OPERATOR_USER", "passEnv": "E2E_OPERATOR_PASS", "default": "deny" },
//     "anonymous":{ "anonymous": true, "default": "login" }
//   }
//
// Expected values: allow, deny, login. A deny is detected by the configured
// denyText in the page body (case-insensitive); a login by the final address.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { launchBrowser, resolveBase } from "./lib/browser.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    routes: ".e2e/routes.json",
    roles: "",
    out: "tmp/e2e/permissions.json",
    shots: "",
    denyText: "",
    viewport: "1440x900",
    timeout: 60000,
    vars: {},
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--routes") args.routes = next();
    else if (arg === "--roles") args.roles = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--shots") args.shots = next();
    else if (arg === "--deny-text") args.denyText = next();
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/permission-matrix.mjs --base URL --routes file [--roles admin,operator,anonymous] [--out file] [--shots dir] [--deny-text text] [--viewport 1440x900] [--var name=value]",
      );
      process.exit(0);
    }
  }
  return args;
}

function substitute(value, vars) {
  return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.routes, "utf8"));
const rawBase = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!rawBase) throw new Error("set --base or baseUrl in the routes file");
const base = await resolveBase(rawBase);
const denyText = args.denyText || config.denyText || "";
const loginPath = config.login?.path ?? "/login";
const vars = { ...(config.variables ?? {}), ...args.vars };
const roles = config.roles ?? {};
const browserConfig = config.browser ?? {};
const [width, height] = (args.viewport || browserConfig.viewport || "1440x900").split("x").map(Number);

const names = args.roles
  ? args.roles.split(",").map((name) => name.trim()).filter(Boolean)
  : Object.keys(roles);
if (names.length === 0) throw new Error("no roles: add a roles block to the routes file or pass --roles");
for (const name of names) {
  if (!roles[name]) throw new Error(`role not found in routes file: ${name}`);
}

function expectedFor(role, route, roleName) {
  const override = route.access?.[roleName];
  if (override) return override;
  if (role.default) return role.default;
  if (route.auth === false) return "allow";
  return role.anonymous ? "login" : "allow";
}

if (args.shots) mkdirSync(resolve(args.shots), { recursive: true });
mkdirSync(dirname(resolve(args.out)), { recursive: true });

const browser = await launchBrowser({ width, height });
const matrix = [];
try {
  await browser.emulate({
    width,
    height,
    timezone: browserConfig.timezone || "",
    locale: browserConfig.locale || "",
    colorScheme: browserConfig.colorScheme || "",
  });
  for (const roleName of names) {
    const role = roles[roleName];
    if (!role.anonymous) {
      const user = process.env[role.userEnv ?? ""];
      const pass = process.env[role.passEnv ?? ""];
      if (!user || !pass) throw new Error(`${roleName}: set ${role.userEnv} and ${role.passEnv}`);
      const landed = await browser.signIn({
        baseUrl: base,
        path: loginPath,
        userSelector: config.login?.user ?? "input[name=username]",
        passSelector: config.login?.pass ?? "input[type=password]",
        submitSelector: config.login?.submit ?? "button[type=submit]",
        userValue: user,
        passValue: pass,
        settleMs: Number(config.login?.settleMs ?? 2500),
      });
      console.log(`\n== ${roleName} == signed in, now at ${landed}`);
    } else {
      await browser.clearCookies();
      console.log(`\n== ${roleName} == signed out`);
    }

    const rows = [];
    for (const route of config.routes ?? []) {
      const path = substitute(route.path, vars);
      const expectedPath = path.split("?")[0];
      const marker = route.marker ?? "h1";
      browser.clearBuffers();
      let measure = null;
      try {
        await browser.goto(`${base}${path}`, { path: expectedPath, settleMs: Number(config.settleMs ?? 700), pathTimeoutMs: 6000 });
        measure = await browser.evaluateJson(`JSON.stringify({
          path: location.pathname,
          marker: Boolean(document.querySelector(${JSON.stringify(marker)})),
          denied: ${denyText ? `(document.body.innerText || "").toLowerCase().includes(${JSON.stringify(denyText.toLowerCase())})` : "false"}
        })`);
      } catch {
        measure = null;
      }
      const finalUrl = await browser.url().catch(() => "");
      const finalPath = (() => {
        try {
          return new URL(finalUrl).pathname;
        } catch {
          return String(finalUrl).split("?")[0];
        }
      })();
      const expected = expectedFor(role, route, roleName);
      const actual = !measure
        ? "unknown"
        : finalPath.startsWith(loginPath.split("?")[0])
          ? "login"
          : measure.denied
            ? "deny"
            : measure.marker && measure.path === expectedPath
              ? "allow"
              : finalPath !== expectedPath
                ? "redirect"
                : "unknown";
      const pass = actual === expected;
      if (args.shots) {
        const screenshot = resolve(join(args.shots, `${roleName}--${route.name}.png`));
        await browser.screenshot(screenshot).catch(() => undefined);
      }
      rows.push({
        name: route.name,
        path,
        expected,
        actual,
        pass,
        finalUrl,
        marker: measure?.marker ?? false,
        denied: measure?.denied ?? false,
      });
      console.log(`${pass ? "PASS" : "FAIL"}  ${route.name}  expected=${expected} actual=${actual} final=${finalPath}`);
    }

    const failed = rows.filter((row) => !row.pass);
    matrix.push({
      role: roleName,
      totals: { routes: rows.length, passed: rows.length - failed.length, failed: failed.length },
      routes: rows,
    });
    console.log(`${rows.length - failed.length}/${rows.length} routes match the expectation for ${roleName}`);
  }
} finally {
  await browser.close();
}

const totals = matrix.reduce(
  (sum, role) => ({
    routes: sum.routes + role.totals.routes,
    passed: sum.passed + role.totals.passed,
    failed: sum.failed + role.totals.failed,
  }),
  { routes: 0, passed: 0, failed: 0 },
);
const payload = { generatedAt: new Date().toISOString(), base, denyText, engine: "cdp", roles: matrix, totals };
writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2));
console.log(`\n${totals.passed}/${totals.routes} role-route pairs match the expectation`);
console.log(`evidence: ${args.out}`);
if (totals.failed > 0) process.exit(1);
