#!/usr/bin/env node
// Snapshot the JSON shape of API responses, then compare two snapshots.
//
//   node scripts/snapshot-shape.mjs --base http://127.0.0.1:3000 \
//     --manifest .e2e/shapes.json --out tmp/e2e/shapes.json
//
//   node scripts/snapshot-shape.mjs --manifest .e2e/shapes.json \
//     --out tmp/e2e/shapes.json --compare tmp/e2e/shapes-before.json
//
// The manifest holds paths and env variable names, never values:
//
//   {
//     "login": { "path": "/api/auth/login", "body": {
//       "username": { "env": "E2E_USER" }, "password": { "env": "E2E_PASS" } } },
//     "requests": [
//       { "name": "health", "path": "/api/health" },
//       { "name": "list", "path": "/api/items", "query": { "page": "1" } }
//     ]
//   }
//
// A removed field or a changed type exits 1. A new field is reported as an
// addition and does not fail the run.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compareShapes, isBreaking, shapeOf } from "./lib/shape.mjs";
import { createClient } from "./lib/runner.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    manifest: ".e2e/shapes.json",
    out: "tmp/e2e/shapes.json",
    compare: "",
    timeout: 30000,
    vars: {},
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--manifest") args.manifest = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--compare") args.compare = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/snapshot-shape.mjs --base URL --manifest file [--out file] [--compare old.json] [--var name=value]");
      process.exit(0);
    }
  }
  return args;
}

function substitute(text, vars) {
  return String(text).replace(/\{\{?([a-zA-Z0-9_]+)\}?\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

function resolveValue(value, vars) {
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, vars));
  if (value && typeof value === "object") {
    if (typeof value.env === "string") {
      const found = process.env[value.env];
      if (found === undefined) throw new Error(`missing environment variable ${value.env}`);
      return found;
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = resolveValue(item, vars);
    return out;
  }
  if (typeof value === "string") return substitute(value, vars);
  return value;
}

const args = parseArgs(process.argv.slice(2));
const manifest = JSON.parse(readFileSync(args.manifest, "utf8"));
const base = (args.base || manifest.baseUrl || "").replace(/\/+$/, "");
if (!base) throw new Error("set --base or baseUrl in the manifest");
const vars = { ...(manifest.variables ?? {}), ...args.vars };
const client = createClient({ baseUrl: base, timeoutMs: args.timeout });

if (manifest.login?.path) {
  const body = resolveValue(manifest.login.body ?? {}, vars);
  const response = await client.call("POST", manifest.login.path, { body });
  if (response.status >= 400) {
    throw new Error(`login failed with ${response.status}: ${JSON.stringify(response.body).slice(0, 200)}`);
  }
}

const shapes = {};
for (const request of manifest.requests ?? []) {
  if (!request.name || !request.path) throw new Error("every request needs a name and a path");
  const query = new URLSearchParams(resolveValue(request.query ?? {}, vars)).toString();
  const path = `${substitute(request.path, vars)}${query ? `?${query}` : ""}`;
  const response = await client.call(request.method ?? "GET", path, {
    body: request.body === undefined ? undefined : resolveValue(request.body, vars),
    headers: resolveValue(request.headers ?? {}, vars),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${request.name}: ${response.status} ${JSON.stringify(response.body).slice(0, 200)}`);
  }
  shapes[request.name] = shapeOf(response.body);
}

const snapshot = { generatedAt: new Date().toISOString(), base, shapes };
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(snapshot, null, 2));
console.log(`snapshot: ${Object.keys(shapes).length} endpoints -> ${args.out}`);

if (args.compare) {
  const before = JSON.parse(readFileSync(args.compare, "utf8"));
  const changes = compareShapes(before, snapshot);
  const breaking = changes.filter(isBreaking);
  for (const change of changes) {
    console.log(`${isBreaking(change) ? "BREAKING" : "ADDED   "}  ${change.path}: ${change.kind} ${change.before ?? ""} ${change.after ?? ""}`.trim());
  }
  console.log(`\n${changes.length} changes, ${breaking.length} breaking`);
  if (breaking.length > 0) process.exit(1);
}
