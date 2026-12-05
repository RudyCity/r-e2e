#!/usr/bin/env node
// Compare two evidence files from the same project and fail on a regression.
//
//   node scripts/compare-runs.mjs --before tmp/e2e/before.json --after tmp/e2e/after.json
//   node scripts/compare-runs.mjs --before old/sweep.json --after new/sweep.json --json tmp/regression.json
//
// Supports the matrix evidence written by lib/runner.mjs and the sweep JSON
// written by sweep.mjs. Exits 1 on a check or route that passed before and now
// fails, on a route that disappeared (with --strict), and on a performance
// regression above the tolerance (with --strict-perf).

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { before: "", after: "", tolerance: 25, json: "", strict: false, strictPerf: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--before") args.before = argv[++index];
    else if (arg === "--after") args.after = argv[++index];
    else if (arg === "--tolerance") args.tolerance = Number(argv[++index]);
    else if (arg === "--json") args.json = argv[++index];
    else if (arg === "--strict") args.strict = true;
    else if (arg === "--strict-perf") args.strictPerf = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/compare-runs.mjs --before file --after file [--tolerance 25] [--json file] [--strict] [--strict-perf]");
      process.exit(0);
    }
  }
  if (!args.before || !args.after) throw new Error("--before and --after are required");
  return args;
}

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function matrixRows(data) {
  const rows = new Map();
  for (const check of data.checks ?? []) {
    if (typeof check.pass !== "boolean") continue;
    rows.set(`${check.area} :: ${check.label}`, check);
  }
  return rows;
}

function sweepRows(data) {
  const rows = new Map();
  for (const route of data.routes ?? []) rows.set(route.name, route);
  return rows;
}

function compareMatrix(before, after) {
  const oldRows = matrixRows(before);
  const newRows = matrixRows(after);
  const regressions = [];
  const fixed = [];
  const removed = [];
  const added = [];

  for (const [key, oldRow] of oldRows) {
    const newRow = newRows.get(key);
    if (!newRow) {
      removed.push(key);
      continue;
    }
    if (oldRow.pass && !newRow.pass) regressions.push({ key, before: oldRow, after: newRow });
    if (!oldRow.pass && newRow.pass) fixed.push(key);
  }
  for (const key of newRows.keys()) if (!oldRows.has(key)) added.push(key);

  const perf = [];
  const oldPerf = before.performance ?? {};
  const newPerf = after.performance ?? {};
  for (const [name, oldValue] of Object.entries(oldPerf)) {
    const newValue = newPerf[name];
    if (!newValue) continue;
    for (const metric of ["medianMs", "p95Ms", "maxMs"]) {
      const oldNumber = Number(oldValue?.[metric] ?? 0);
      const newNumber = Number(newValue?.[metric] ?? 0);
      if (oldNumber <= 0) continue;
      const delta = ((newNumber - oldNumber) / oldNumber) * 100;
      if (delta > args.tolerance && newNumber - oldNumber > 2) {
        perf.push({ name, metric, before: oldNumber, after: newNumber, delta: Number(delta.toFixed(1)) });
      }
    }
  }

  return { regressions, fixed, removed, added, perf };
}

function compareSweep(before, after) {
  const oldRows = sweepRows(before);
  const newRows = sweepRows(after);
  const regressions = [];
  const fixed = [];
  const removed = [];
  const added = [];

  for (const [name, oldRow] of oldRows) {
    const newRow = newRows.get(name);
    if (!newRow) {
      removed.push(name);
      continue;
    }
    const oldErrors = String(oldRow.errors ?? "").length;
    const newErrors = String(newRow.errors ?? "").length;
    const overflowWorse = Number(newRow.overflow ?? 0) > Math.max(0, Number(oldRow.overflow ?? 0));
    if ((oldRow.pass && !newRow.pass) || newErrors > oldErrors || overflowWorse) {
      regressions.push({ key: name, before: oldRow, after: newRow });
    }
    if (!oldRow.pass && newRow.pass) fixed.push(name);
  }
  for (const name of newRows.keys()) if (!oldRows.has(name)) added.push(name);

  return { regressions, fixed, removed, added, perf: [] };
}

const args = parseArgs(process.argv.slice(2));
const before = read(args.before);
const after = read(args.after);
const kind = Array.isArray(before.checks) && Array.isArray(after.checks) ? "matrix" : "sweep";
const result = kind === "matrix" ? compareMatrix(before, after) : compareSweep(before, after);

for (const item of result.regressions) {
  console.log(`REGRESSION  ${item.key}`);
  if (item.after?.status) console.log(`            before status ${item.before?.status ?? "?"}, after ${item.after.status}`);
}
for (const item of result.fixed) console.log(`FIXED       ${item}`);
for (const item of result.removed) console.log(`REMOVED     ${item}`);
for (const item of result.added) console.log(`ADDED       ${item}`);
for (const item of result.perf) {
  console.log(`SLOWER      ${item.name} ${item.metric}: ${item.before} -> ${item.after} (${item.delta}%)`);
}

const summary = {
  generatedAt: new Date().toISOString(),
  kind,
  before: args.before,
  after: args.after,
  totals: {
    regressions: result.regressions.length,
    fixed: result.fixed.length,
    removed: result.removed.length,
    added: result.added.length,
    slower: result.perf.length,
  },
  regressions: result.regressions.map((item) => ({
    key: item.key,
    beforeStatus: item.before?.status ?? null,
    afterStatus: item.after?.status ?? null,
    beforePass: item.before?.pass ?? null,
    afterPass: item.after?.pass ?? null,
  })),
  fixed: result.fixed,
  removed: result.removed,
  added: result.added,
  slower: result.perf,
};

console.log(
  `\nregressions ${summary.totals.regressions}, fixed ${summary.totals.fixed}, removed ${summary.totals.removed}, added ${summary.totals.added}, slower ${summary.totals.slower}`,
);
if (args.json) {
  mkdirSync(dirname(args.json), { recursive: true });
  writeFileSync(args.json, JSON.stringify(summary, null, 2));
  console.log(`json: ${args.json}`);
}

const failed =
  result.regressions.length > 0 ||
  (args.strict && result.removed.length > 0) ||
  (args.strictPerf && result.perf.length > 0);
if (failed) process.exit(1);
