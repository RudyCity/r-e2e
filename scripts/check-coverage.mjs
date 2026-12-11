#!/usr/bin/env node
// Fail when the evidence no longer covers what the adapter declares.
//
//   node scripts/check-coverage.mjs --evidence tmp/e2e/hasil.json \
//     --coverage .e2e/coverage.json [--json tmp/e2e/coverage.json]
//
// Coverage file:
//   {
//     "minTotal": 100,
//     "allowExtraAreas": false,
//     "areas": {
//       "authentication": { "min": 12 },
//       "core lifecycle": { "min": 40, "exact": 42 }
//     }
//   }
//
// A declared area missing from the evidence, an area below its minimum or
// unequal to its exact count, a total below the baseline, an area the
// evidence has but the coverage file does not declare, or area totals that
// do not add up to the evidence total are all violations. A total lower
// than the baseline means a block was skipped, and a green matrix over
// fewer checks is not the same matrix.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { evidence: "", coverage: "", json: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--evidence") args.evidence = argv[++index];
    else if (arg === "--coverage") args.coverage = argv[++index];
    else if (arg === "--json") args.json = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/check-coverage.mjs --evidence file --coverage file [--json file]");
      process.exit(0);
    }
  }
  if (!args.evidence || !args.coverage) throw new Error("--evidence and --coverage are required");
  return args;
}

const args = parseArgs(process.argv.slice(2));
const evidence = JSON.parse(readFileSync(args.evidence, "utf8"));
const coverage = JSON.parse(readFileSync(args.coverage, "utf8"));

const declared = coverage.areas ?? {};
if (Object.keys(declared).length === 0 && coverage.minTotal === undefined) {
  throw new Error("coverage declares nothing: set areas and/or minTotal, or the gate would verify nothing");
}

const evidenceAreas = new Map((evidence.areas ?? []).map((entry) => [entry.area, entry]));
const areaSum = [...evidenceAreas.values()].reduce((total, entry) => total + (entry.total ?? 0), 0);
const scoredChecks = (evidence.checks ?? []).filter((entry) => typeof entry.pass === "boolean").length;
const totalChecks = evidence.totals?.checks ?? (evidenceAreas.size > 0 ? areaSum : scoredChecks);

const violations = [];
const rows = [];

function violate(area, detail) {
  violations.push({ area, detail });
  console.log(`FAIL  ${area}  ${detail}`);
}

if (areaSum > 0 && evidence.totals?.checks !== undefined && areaSum !== evidence.totals.checks) {
  violate("(evidence)", `area totals sum to ${areaSum} but totals.checks is ${evidence.totals.checks}; the evidence file is internally inconsistent`);
}

for (const [name, rule] of Object.entries(declared)) {
  const entry = evidenceAreas.get(name);
  const actual = entry?.total ?? null;
  const wanted = rule?.exact !== undefined ? `exactly ${rule.exact}` : rule?.min !== undefined ? `at least ${rule.min}` : "present";
  if (!entry) {
    rows.push({ area: name, expected: wanted, actual: null, pass: false });
    violate(name, `missing from the evidence (declared in coverage as ${wanted}); the block was skipped or renamed`);
    continue;
  }
  let pass = true;
  if (rule?.exact !== undefined && actual !== rule.exact) {
    pass = false;
    violate(name, `${actual} checks, expected exactly ${rule.exact}`);
  } else if (rule?.min !== undefined && actual < rule.min) {
    pass = false;
    violate(name, `${actual} checks is below the declared minimum ${rule.min}; a block was skipped`);
  }
  rows.push({ area: name, expected: wanted, actual, pass });
  if (pass) console.log(`PASS  ${name}  ${actual} checks (${wanted})`);
}

if (coverage.allowExtraAreas !== true) {
  for (const name of evidenceAreas.keys()) {
    if (!(name in declared)) {
      violations.push({ area: name, detail: "in the evidence but not declared in coverage" });
      rows.push({ area: name, expected: "declared in coverage", actual: evidenceAreas.get(name).total ?? null, pass: false });
      console.log(`FAIL  ${name}  in the evidence but not declared in coverage; update .e2e/coverage.json or set allowExtraAreas`);
    }
  }
}

if (coverage.minTotal !== undefined && totalChecks < coverage.minTotal) {
  violate("(total)", `${totalChecks} checks is below the baseline ${coverage.minTotal}; the matrix shrank`);
}

const passedRows = rows.filter((row) => row.pass).length;
const summary = {
  generatedAt: new Date().toISOString(),
  evidence: args.evidence,
  coverage: args.coverage,
  totals: { checks: totalChecks, declaredAreas: Object.keys(declared).length, evidenceAreas: evidenceAreas.size, violations: violations.length },
  rows,
  violations,
};
if (args.json) {
  mkdirSync(dirname(args.json), { recursive: true });
  writeFileSync(args.json, JSON.stringify(summary, null, 2));
  console.log(`json: ${args.json}`);
}

console.log(`\n${passedRows}/${rows.length} declared areas covered, ${totalChecks} checks, ${violations.length} violation(s)`);
if (violations.length > 0) process.exitCode = 1;
