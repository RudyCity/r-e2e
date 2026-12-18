#!/usr/bin/env node
// Growth gate: compare a measurement at the current dataset with the same
// measurement at an amplified dataset, then project the budget.
//
//   node scripts/growth.mjs --config .e2e/growth.json
//   node scripts/growth.mjs --base-evidence tmp/e2e/hasil.json \
//     --scaled-evidence tmp/e2e/hasil-scaled.json --factor 10 --budget 100
//
// The scaled run is produced by seeding a copy with more rows (the adapter says
// how) and rerunning the benchmark. A ratio above --growth-ratio is a growth
// flag even when today's number is inside the budget. Without scaled evidence
// the tool projects linearly and labels the row "projected"; that is an
// assumption, not a measurement.
//
// Config:
//   {
//     "budgetP95Ms": 100,
//     "growthRatio": 1.5,
//     "factor": 10,
//     "base": { "label": "3.674 voters", "evidence": "tmp/e2e/hasil.json" },
//     "scaled": { "label": "36.740 voters", "evidence": "tmp/e2e/hasil-scaled.json" },
//     "endpoints": ["dasbor event seed", "daftar pemilih 3.674 baris"]
//   }

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { config: ".e2e/growth.json", baseEvidence: "", scaledEvidence: "", factor: 0, budget: 0, growthRatio: 1.5, out: "tmp/e2e/growth.json", endpoints: [], requireMeasured: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--config") args.config = next();
    else if (arg === "--base-evidence") args.baseEvidence = next();
    else if (arg === "--scaled-evidence") args.scaledEvidence = next();
    else if (arg === "--factor") args.factor = Number(next());
    else if (arg === "--budget") args.budget = Number(next());
    else if (arg === "--growth-ratio") args.growthRatio = Number(next());
    else if (arg === "--out") args.out = next();
    else if (arg === "--endpoint") args.endpoints.push(next());
    else if (arg === "--require-measured") args.requireMeasured = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/growth.mjs [--config .e2e/growth.json] [--base-evidence file] [--scaled-evidence file] [--factor 10] [--budget 100] [--growth-ratio 1.5] [--endpoint name] [--require-measured] [--out file]");
      process.exit(0);
    }
  }
  return args;
}

function readEvidence(path) {
  if (!path) return null;
  const full = path;
  if (!existsSync(full)) throw new Error(`evidence not found: ${path}`);
  return JSON.parse(readFileSync(full, "utf8"));
}

const args = parseArgs(process.argv.slice(2));
const config = existsSync(args.config) ? JSON.parse(readFileSync(args.config, "utf8")) : {};
const basePath = args.baseEvidence || config.base?.evidence || "";
const scaledPath = args.scaledEvidence || config.scaled?.evidence || "";
if (!basePath) throw new Error("set --base-evidence or base.evidence in the config");
const factor = args.factor || Number(config.factor ?? config.scaled?.factor ?? 10);
const budget = args.budget || Number(config.budgetP95Ms ?? 100);
const growthRatio = args.growthRatio || Number(config.growthRatio ?? 1.5);
const endpoints = args.endpoints.length > 0 ? args.endpoints : (config.endpoints ?? []);
const requireMeasured = args.requireMeasured || config.requireMeasured === true;

const baseEvidence = readEvidence(basePath);
const scaledEvidence = scaledPath ? readEvidence(scaledPath) : null;
if (scaledEvidence && scaledEvidence.performance && baseEvidence.performance) {
  const scaledNames = new Set(Object.keys(scaledEvidence.performance));
  const baseNames = new Set(Object.keys(baseEvidence.performance));
  const missingInScaled = [...baseNames].filter((name) => !scaledNames.has(name));
  if (missingInScaled.length > 0) console.log(`WARN  ${missingInScaled.length} endpoint(s) missing from the scaled run`);
}
const names = endpoints.length > 0 ? endpoints : Object.keys(baseEvidence.performance ?? {});

const rows = [];
for (const name of names) {
  const base = baseEvidence.performance?.[name];
  if (!base) {
    rows.push({ name, verdict: "missing-base", pass: false });
    continue;
  }
  const scaled = scaledEvidence?.performance?.[name] ?? null;
  const baseP95 = Number(base.p95Ms ?? base.medianMs ?? 0);
  const scaledP95 = scaled ? Number(scaled.p95Ms ?? scaled.medianMs ?? 0) : null;
  const observedFactor = scaledP95 !== null && baseP95 > 0 ? scaledP95 / baseP95 : null;
  const projected = scaledP95 !== null ? scaledP95 : baseP95 * factor;
  const measured = scaledP95 !== null;
  const breach = projected > budget;
  const growth = (observedFactor !== null && observedFactor >= growthRatio) || (projected > budget && baseP95 > 0);
  let verdict = "ok";
  if (!measured) verdict = requireMeasured ? "unmeasured" : projected > budget ? "projected-breach" : "projected-ok";
  else if (projected > budget) verdict = "breach";
  else if (observedFactor !== null && observedFactor >= growthRatio) verdict = "growth";
  rows.push({
    name,
    baseP95,
    scaledP95,
    measured,
    factor: Number(factor),
    observedFactor: observedFactor === null ? null : Number(observedFactor.toFixed(2)),
    projectedP95: Number(projected.toFixed(1)),
    budget,
    verdict,
    growth,
    pass: !breach && (!requireMeasured || measured),
  });
}

const breaches = rows.filter((row) => !row.pass);
const growthFlags = rows.filter((row) => row.growth);
const unmeasured = rows.filter((row) => requireMeasured && !row.measured);
const payload = {
  generatedAt: new Date().toISOString(),
  base: { path: basePath, label: config.base?.label ?? null },
  scaled: scaledPath ? { path: scaledPath, label: config.scaled?.label ?? null } : null,
  factor,
  budget,
  growthRatio,
  requireMeasured,
  assumption: scaledPath ? "measured at the amplified dataset" : `linear projection x${factor} from the current dataset`,
  totals: { endpoints: rows.length, breaches: breaches.length, growthFlags: growthFlags.length, unmeasured: unmeasured.length },
  endpoints: rows,
};
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(payload, null, 2));

for (const row of rows) {
  const measured = row.measured ? `${row.baseP95} -> ${row.scaledP95} ms (x${row.observedFactor})` : `${row.baseP95} ms, projected x${row.factor} = ${row.projectedP95} ms`;
  console.log(`${row.pass ? "PASS" : "FAIL"}  ${row.name}  ${measured}  budget ${row.budget} ms  ${row.verdict}`);
}
console.log(`\n${rows.length - breaches.length}/${rows.length} endpoints inside the budget, ${growthFlags.length} growth flag(s)`);
if (requireMeasured && !scaledPath) {
  console.log(`FAIL  amplified evidence is required; a projection from the staging dataset is not a measurement`);
}
if (requireMeasured && scaledPath && unmeasured.length > 0) {
  console.log(`FAIL  ${unmeasured.length} endpoint(s) unmeasured in the amplified evidence: ${unmeasured.slice(0, 6).map((row) => row.name).join(", ")}`);
}
console.log(`assumption: ${payload.assumption}`);
console.log(`evidence: ${args.out}`);
if (breaches.length > 0 || (requireMeasured && (!scaledPath || unmeasured.length > 0))) process.exit(1);
