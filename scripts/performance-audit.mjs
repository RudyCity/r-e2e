#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { evidence: "", ui: "", budgets: "", scaled: "", out: "tmp/e2e/performance-audit.json", top: 10 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--evidence") args.evidence = argv[++index];
    else if (arg === "--ui") args.ui = argv[++index];
    else if (arg === "--budgets") args.budgets = argv[++index];
    else if (arg === "--scaled") args.scaled = argv[++index];
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--top") args.top = Number(argv[++index]);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/performance-audit.mjs --evidence matrix.json [--ui sweep.json] [--budgets budgets.json] [--scaled scaled-matrix.json] [--top 10] [--out report.json]");
      process.exit(0);
    }
  }
  if (!args.evidence) throw new Error("--evidence is required");
  if (!Number.isInteger(args.top) || args.top < 1) throw new Error("--top must be a positive integer");
  return args;
}

function read(path) {
  return path ? JSON.parse(readFileSync(path, "utf8")) : null;
}

const args = parseArgs(process.argv.slice(2));
const evidence = read(args.evidence);
const ui = read(args.ui);
const budgets = read(args.budgets) ?? {};
const scaled = read(args.scaled);
const perf = evidence.performance ?? {};
const names = Object.keys(perf);
if (names.length === 0 && !ui?.routes?.length) throw new Error("no endpoint performance or UI route evidence found");

const endpoints = names.map((name) => {
  const value = perf[name] ?? {};
  const override = [name, name.replace(/^bench:/, ""), value.path].find((key) => key && budgets.endpoints?.[key]);
  const budget = { ...(budgets.default ?? {}), ...(override ? budgets.endpoints[override] : {}) };
  const median = Number(value.medianMs);
  const p95 = Number(value.p95Ms);
  const max = Number(value.maxMs);
  const scaledValue = scaled?.performance?.[name];
  const scaledP95 = scaledValue ? Number(scaledValue.p95Ms ?? scaledValue.medianMs) : null;
  const flags = [];
  const recommendations = [];
  if (Number.isFinite(budget.p95Ms) && p95 > budget.p95Ms) {
    flags.push("p95-budget-breach");
    recommendations.push("Trace this operation and separate server, database, and downstream dependency time; inspect query plans and payload size.");
  }
  if (Number.isFinite(budget.maxMs) && max > budget.maxMs) {
    flags.push("max-budget-breach");
    recommendations.push("Investigate intermittent stalls, lock/contention, retries, cold paths, and external calls.");
  }
  if (median > 0 && Number.isFinite(p95) && p95 / median >= 3) {
    flags.push("high-tail-variance");
    recommendations.push("Compare slow samples with normal samples; inspect data-dependent queries, contention, cache misses, and retries.");
  }
  if (Number.isFinite(p95) && p95 > 1000) {
    flags.push("high-absolute-latency");
    recommendations.push("Profile the slow path; inspect pagination, N+1 queries, serialization, and large response transfer.");
  }
  const growthRatio = scaledP95 !== null && p95 > 0 ? Number((scaledP95 / p95).toFixed(2)) : null;
  if (growthRatio !== null && growthRatio >= 1.5) {
    flags.push("dataset-growth-regression");
    recommendations.push("Compare query plans and row scans at base versus scaled data; check indexes and unbounded list operations.");
  }
  if (flags.length === 0) recommendations.push("No threshold anomaly found in supplied measurements; this does not prove the operation has no bottleneck.");
  return {
    name,
    path: value.path ?? "",
    samples: value.samples ?? null,
    medianMs: Number.isFinite(median) ? median : null,
    p95Ms: Number.isFinite(p95) ? p95 : null,
    maxMs: Number.isFinite(max) ? max : null,
    budget,
    scaledP95Ms: scaledP95 !== null && Number.isFinite(scaledP95) ? scaledP95 : null,
    scaledRatio: growthRatio,
    flags,
    recommendations,
  };
}).sort((a, b) => (b.p95Ms ?? -1) - (a.p95Ms ?? -1));

const routes = (ui?.routes ?? []).map((route) => {
  const timing = route.navigationTiming ?? {};
  const resources = route.resourceAudit ?? {};
  const largeResources = (resources.largest ?? []).filter((entry) => Number(entry.transferSize) >= 500_000);
  const slowResources = (resources.slowest ?? []).filter((entry) => Number(entry.durationMs) >= 1_000);
  return {
    name: route.name,
    path: route.path,
    responseStartMs: timing.responseStartMs ?? null,
    domInteractiveMs: timing.domInteractiveMs ?? null,
    domContentLoadedMs: timing.domContentLoadedMs ?? null,
    loadEventMs: timing.loadEventMs ?? null,
    flags: [
      ...(Number(timing.responseStartMs) >= 1000 ? ["slow-first-byte"] : []),
      ...(Number(timing.domContentLoadedMs) >= 3000 ? ["slow-dom-ready"] : []),
      ...(Number(timing.loadEventMs) >= 5000 ? ["slow-load-event"] : []),
      ...(Number(resources.transferSize) >= 1_000_000 ? ["high-resource-transfer"] : []),
      ...(largeResources.length > 0 ? ["large-resource"] : []),
      ...(slowResources.length > 0 ? ["slow-resource"] : []),
    ],
    resourceAudit: resources,
    recommendations: [
      ...(Number(timing.responseStartMs) >= 1000 ? ["Inspect server/edge time-to-first-byte separately from client rendering."] : []),
      ...(largeResources.length > 0 ? ["Inspect the large asset paths for compression, caching, image sizing, and unused bundle code."] : []),
      ...(slowResources.length > 0 ? ["Inspect slow resource paths in a browser trace; compare origin latency, transfer, and dependency waterfalls."] : []),
      ...(Number(resources.transferSize) >= 1_000_000 ? ["Review total same-origin transfer size and defer non-critical resources."] : []),
    ],
    note: "Single navigation sample; repeat under controlled conditions before treating as a regression.",
  };
}).sort((a, b) => (b.loadEventMs ?? -1) - (a.loadEventMs ?? -1));

const result = {
  generatedAt: new Date().toISOString(),
  inputs: { evidence: args.evidence, ui: args.ui || null, budgets: args.budgets || null, scaled: args.scaled || null },
  totals: {
    endpoints: endpoints.length,
    endpointFlags: endpoints.reduce((count, endpoint) => count + endpoint.flags.length, 0),
    routes: routes.length,
    routeFlags: routes.reduce((count, route) => count + route.flags.length, 0),
  },
  topEndpoints: endpoints.slice(0, args.top),
  endpoints,
  routes,
  caveat: "Flags are evidence-based investigation leads, not root-cause diagnoses. UI navigation timings are single samples; use repeated controlled runs, traces, and profiling to confirm causes.",
};
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(result, null, 2));
for (const endpoint of endpoints.slice(0, args.top)) {
  console.log(`${endpoint.flags.length ? "INVESTIGATE" : "OK"}  ${endpoint.name}  p95=${endpoint.p95Ms ?? "?"}ms median=${endpoint.medianMs ?? "?"}ms max=${endpoint.maxMs ?? "?"}ms ${endpoint.flags.join(",") || "no-threshold-flag"}`);
}
for (const route of routes) {
  console.log(`${route.flags.length ? "INVESTIGATE" : "UI"}  ${route.name}  responseStart=${route.responseStartMs ?? "?"}ms DOM=${route.domContentLoadedMs ?? "?"}ms load=${route.loadEventMs ?? "?"}ms ${route.flags.join(",")}`);
}
console.log(`\n${endpoints.length} endpoint(s), ${routes.length} UI route(s); ${result.totals.endpointFlags + result.totals.routeFlags} investigation flag(s)`);
console.log(`evidence: ${args.out}`);
