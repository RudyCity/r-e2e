#!/usr/bin/env node
// Fail when an endpoint exceeds the performance budget declared in the adapter.
//
//   node scripts/check-budgets.mjs --evidence tmp/e2e/hasil.json \
//     --budgets .e2e/budgets.json
//
// Budget file:
//   {
//     "default": { "p95Ms": 100, "maxMs": 400 },
//     "endpoints": {
//       "daftar pemilih": { "p95Ms": 50 },
//       "GET /api/items": { "p95Ms": 25 }
//     }
//   }
//
// A key may be the evidence label or the request path recorded in the evidence.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { evidence: "", budgets: "", json: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--evidence") args.evidence = argv[++index];
    else if (arg === "--budgets") args.budgets = argv[++index];
    else if (arg === "--json") args.json = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/check-budgets.mjs --evidence file --budgets file [--json file]");
      process.exit(0);
    }
  }
  if (!args.evidence || !args.budgets) throw new Error("--evidence and --budgets are required");
  return args;
}

const args = parseArgs(process.argv.slice(2));
const evidence = JSON.parse(readFileSync(args.evidence, "utf8"));
const budgets = JSON.parse(readFileSync(args.budgets, "utf8"));
const performance = evidence.performance ?? {};
const names = Object.keys(performance);
if (names.length === 0) throw new Error("evidence has no performance section");

const violations = [];
const rows = [];
for (const name of names) {
  const value = performance[name];
  const overrides = budgets.endpoints ?? {};
  const alias = [name, name.replace(/^bench:/, ""), value.path].find((key) => key !== undefined && overrides[key]);
  const budget = {
    ...(budgets.default ?? {}),
    ...(alias ? overrides[alias] : {}),
  };
  const row = {
    name,
    path: value.path ?? "",
    medianMs: value.medianMs ?? null,
    p95Ms: value.p95Ms ?? null,
    maxMs: value.maxMs ?? null,
    samples: value.samples ?? null,
    budget,
    pass: true,
  };
  for (const metric of ["medianMs", "p95Ms", "maxMs"]) {
    const limit = budget[metric];
    const actual = value[metric];
    if (typeof limit === "number" && typeof actual === "number" && actual > limit) {
      row.pass = false;
      violations.push({ name, path: row.path, metric, actual, limit });
    }
  }
  rows.push(row);
}

for (const row of rows) {
  const limits = Object.entries(row.budget)
    .filter(([, value]) => typeof value === "number")
    .map(([key, value]) => `${key} ${value}`)
    .join(", ");
  if (row.pass) {
    console.log(`PASS  ${row.name}  p95=${row.p95Ms} max=${row.maxMs}${limits ? `  budget ${limits}` : ""}`);
  } else {
    console.log(`FAIL  ${row.name}  p95=${row.p95Ms} max=${row.maxMs}${limits ? `  budget ${limits}` : ""}`);
  }
}
for (const violation of violations) {
  console.log(`BREACH  ${violation.name} ${violation.metric}: ${violation.actual} > ${violation.limit}`);
}

const summary = {
  generatedAt: new Date().toISOString(),
  evidence: args.evidence,
  budgets: args.budgets,
  totals: { endpoints: rows.length, violations: violations.length },
  rows,
  violations,
};
if (args.json) {
  mkdirSync(dirname(args.json), { recursive: true });
  writeFileSync(args.json, JSON.stringify(summary, null, 2));
  console.log(`json: ${args.json}`);
}

console.log(`\n${violations.length} budget violations across ${rows.length} endpoints`);
if (violations.length > 0) process.exit(1);
