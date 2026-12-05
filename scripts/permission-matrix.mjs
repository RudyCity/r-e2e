#!/usr/bin/env node
// Permission matrix: visit every route as every role and compare the observed
// access with the expectation declared in the routes file.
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
// denyText in the page body; a login is detected by the final address.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAgent } from "./lib/agent.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    routes: ".e2e/routes.json",
    roles: "",
    out: "tmp/e2e/permissions.json",
    shots: "",
    denyText: "",
    bin: "agent-browser",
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
    else if (arg === "--bin") args.bin = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/permission-matrix.mjs --base URL --routes file [--roles admin,operator,anonymous] [--out file] [--shots dir] [--deny-text text] [--var name=value]",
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
const base = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!base) throw new Error("set --base or baseUrl in the routes file");
const denyText = args.denyText || config.denyText || "";
const loginPath = config.login?.path ?? "/login";
const vars = { ...(config.variables ?? {}), ...args.vars };
const roles = config.roles ?? {};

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

const agent = createAgent({ bin: args.bin, timeout: args.timeout });
if (args.shots) mkdirSync(args.shots, { recursive: true });
agent.prime();

const matrix = [];
for (const roleName of names) {
  const role = roles[roleName];
  if (!role.anonymous) {
    const user = process.env[role.userEnv];
    const pass = process.env[role.passEnv];
    if (!user || !pass) throw new Error(`${roleName}: set ${role.userEnv} and ${role.passEnv}`);
    const landed = await agent.signIn({
      baseUrl: base,
      path: loginPath,
      userSelector: config.login?.user ?? "input[name=username]",
      passSelector: config.login?.pass ?? "input[type=password]",
      userValue: user,
      passValue: pass,
      settleMs: Number(config.login?.settleMs ?? 2500),
    });
    console.log(`\n== ${roleName} == signed in, now at ${landed}`);
  } else {
    agent.cookiesClear();
    console.log(`\n== ${roleName} == signed out`);
  }

  const rows = [];
  for (const route of config.routes ?? []) {
    const path = substitute(route.path, vars);
    const target = `${base}${path}`;
    agent.open(target);

    let current = "";
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await agent.sleep(300);
      current = agent.url();
      if (current.split("?")[0] === target.split("?")[0]) break;
    }
    agent.run(["wait", "--load", "networkidle"]);
    await agent.sleep(200);

    const marker = route.marker ?? "h1";
    const expression = `JSON.stringify({
      path: location.pathname,
      marker: Boolean(document.querySelector(${JSON.stringify(marker)})),
      denied: ${denyText ? `(document.body.innerText || "").toLowerCase().includes(${JSON.stringify(denyText.toLowerCase())})` : "false"}
    })`;
    let measure = null;
    try {
      measure = agent.evalJson(expression);
    } catch {
      measure = null;
    }

    const finalPath = (() => {
      try {
        return new URL(current).pathname;
      } catch {
        return current.split("?")[0];
      }
    })();
    const expected = expectedFor(role, route, roleName);
    const actual = !measure
      ? "unknown"
      : finalPath.startsWith(loginPath.split("?")[0])
        ? "login"
        : measure.denied
          ? "deny"
          : measure.marker && measure.path === path.split("?")[0]
            ? "allow"
            : finalPath !== path.split("?")[0]
              ? "redirect"
              : "unknown";
    const pass = actual === expected;
    if (args.shots) {
      agent.screenshot(join(args.shots, `${roleName}--${route.name}.png`));
    }
    rows.push({ name: route.name, path, expected, actual, pass, finalUrl: current, marker: measure?.marker ?? false, denied: measure?.denied ?? false });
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

const totals = matrix.reduce(
  (sum, role) => ({
    routes: sum.routes + role.totals.routes,
    passed: sum.passed + role.totals.passed,
    failed: sum.failed + role.totals.failed,
  }),
  { routes: 0, passed: 0, failed: 0 },
);
const payload = { generatedAt: new Date().toISOString(), base, denyText, roles: matrix, totals };
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(payload, null, 2));
console.log(`\n${totals.passed}/${totals.routes} role-route pairs match the expectation`);
console.log(`evidence: ${args.out}`);
if (totals.failed > 0) process.exit(1);
