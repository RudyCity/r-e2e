#!/usr/bin/env node
// Fail when the evidence no longer covers what the adapter declares.
//
//   node scripts/check-coverage.mjs --evidence tmp/e2e/hasil.json \
//     --coverage .e2e/coverage.json [--json tmp/e2e/coverage.json] \
//     [--manifest tmp/e2e/run-manifest.json]
//
// Coverage file:
//   {
//     "minTotal": 100,
//     "allowExtraAreas": false,
//     "areas": {
//       "authentication": { "min": 12 },
//       "core lifecycle": { "min": 40, "exact": 42 }
//     },
//     "writeActions": {
//       "entities": {
//         "tenant": ["create", "edit", "delete"],
//         "product": ["create", "edit", "delete"]
//       }
//     },
//     "features": {
//       "tenant-onboarding": 1,
//       "subscription-provisioning": 1,
//       "payment-midtrans": 1
//     },
//     "businessRules": ["billing", "commission", "payout", "refund"],
//     "probes": { "invariant": 4, "race": 2, "rate-limit": 1, "destructive": 3 },
//     "performance": {
//       "minEndpoints": 12,
//       "minSamples": 15,
//       "requireAmplified": true,
//       "scaledEvidence": "tmp/e2e/hasil-scaled.json",
//       "requiredEndpoints": ["GET /api/orders"]
//     },
//     "requiredSteps": ["typecheck", "build"]
//   }
//
// A declared area missing from the evidence, an area below its minimum or
// unequal to its exact count, a total below the baseline, an area the
// evidence has but the coverage file does not declare, or area totals that
// do not add up to the evidence total are all violations. A total lower
// than the baseline means a block was skipped, and a green matrix over
// fewer checks is not the same matrix.
//
// The semantic sections go further than counting checks. A write action is
// only covered when a passing check carries `write`, `entity:<name>`, and
// `verb:<create|edit|delete>` tags (suite.action emits them). A business rule
// needs a passing check tagged `rule:<name>` (suite.rule). A probe needs a
// passing check tagged `probe:<kind>` (suite.probe, suite.invariant).
// A complete feature journey needs a passing final assertion tagged
// `feature:<name>` (suite.feature); callers should make that assertion only
// after exercising the whole flow and confirming its persisted terminal state.
// Performance evidence must name enough endpoints, carry enough samples per
// endpoint, and — when requireAmplified is set — have a measured run on the
// amplified dataset rather than a linear projection. Dataset rows must be
// recorded as evidence.dataset.rows; the scaled run must meet minGrowthFactor.
// requiredSteps reads the
// run manifest: a skipped production build is a violation, not a pass.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

function parseArgs(argv) {
  const args = { evidence: "", coverage: "", json: "", manifest: "tmp/e2e/run-manifest.json", flows: "", staleAfterMs: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--evidence") args.evidence = argv[++index];
    else if (arg === "--coverage") args.coverage = argv[++index];
    else if (arg === "--json") args.json = argv[++index];
    else if (arg === "--manifest") args.manifest = argv[++index];
    else if (arg === "--flows") args.flows = argv[++index];
    else if (arg === "--stale-after-ms") args.staleAfterMs = Number(argv[++index]);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/check-coverage.mjs --evidence file --coverage file [--json file] [--manifest file] [--flows journal.json] [--stale-after-ms n]");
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
const hasSemantic =
  coverage.writeActions !== undefined ||
  coverage.features !== undefined ||
  coverage.businessRules !== undefined ||
  coverage.probes !== undefined ||
  coverage.performance !== undefined ||
  coverage.requiredSteps !== undefined ||
  coverage.requireFlowCompletion === true;
if (Object.keys(declared).length === 0 && coverage.minTotal === undefined && !hasSemantic) {
  throw new Error("coverage declares nothing: set areas, minTotal, or a semantic section, or the gate would verify nothing");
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

function row(area, expected, actual, pass) {
  rows.push({ area, expected, actual, pass });
  if (pass) console.log(`PASS  ${area}  ${actual} (${expected})`);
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

// --------------------------------------------------------- semantic coverage
const passedChecks = (evidence.checks ?? []).filter((entry) => entry.pass === true);
const tagsOf = (entry) => new Set(Array.isArray(entry.tags) ? entry.tags : []);
function countWithTag(tag) {
  return passedChecks.filter((entry) => tagsOf(entry).has(tag)).length;
}
const flowEvidence = args.flows
  ? JSON.parse(readFileSync(args.flows, "utf8"))
  : { flows: evidence.flows ?? [] };

const VERB_ALIASES = {
  create: ["create", "add", "new"],
  edit: ["edit", "update", "patch"],
  delete: ["delete", "remove", "destroy"],
};

// Write actions: every entity x verb pair needs a passing tagged check.
if (coverage.writeActions !== undefined) {
  let entities = {};
  const config = coverage.writeActions;
  if (Array.isArray(config)) {
    for (const name of config) entities[name] = ["create", "edit", "delete"];
  } else if (config?.entities && typeof config.entities === "object") {
    entities = config.entities;
  } else if (config && typeof config === "object") {
    entities = config;
  }
  for (const [entity, rawVerbs] of Object.entries(entities)) {
    const verbs = Array.isArray(rawVerbs) ? rawVerbs : rawVerbs?.verbs ?? ["create", "edit", "delete"];
    const entityTag = `entity:${entity}`;
    for (const verb of verbs) {
      const aliases = VERB_ALIASES[verb] ?? [verb];
      const found = passedChecks.some((entry) => {
        const tags = tagsOf(entry);
        return tags.has("write") && tags.has(entityTag) && aliases.some((alias) => tags.has(`verb:${alias}`));
      });
      const area = `write:${entity}:${verb}`;
      const expected = `passing check tagged write + ${entityTag} + verb:${aliases[0]}`;
      row(area, expected, found ? "covered" : null, found);
      if (!found) violate(area, `no ${expected}; the ${verb} action for ${entity} was not exercised`);
    }
  }
}

// End-to-end feature journeys: each declared feature needs at least the
// configured number of passing final-state assertions.
if (coverage.features !== undefined) {
  const features = Array.isArray(coverage.features)
    ? Object.fromEntries(coverage.features.map((name) => [name, 1]))
    : Object.fromEntries(
        Object.entries(coverage.features ?? {}).map(([name, value]) => [name, typeof value === "number" ? value : Number(value?.min ?? 1)]),
      );
  for (const [name, min] of Object.entries(features)) {
    const count = countWithTag(`feature:${name}`);
    const area = `feature:${name}`;
    row(area, `at least ${min} passing complete-flow assertion(s)`, count, count >= min);
    if (count < min) violate(area, `${count} passing complete-flow assertion(s) tagged feature:${name}, expected at least ${min}; the feature journey is missing or failed`);
    if (coverage.requireFlowCompletion === true) {
      const flow = (flowEvidence.flows ?? []).find((entry) => entry.name === name);
      const flowPass = flow?.status === "completed" && flow.steps?.every((step) => step.status === "passed");
      row(`flow:${name}`, "completed with every ordered step passed", flow?.status ?? "missing", flowPass);
      if (!flowPass) {
        const staleAfterMs = args.staleAfterMs ?? Number(coverage.flowStaleAfterMs ?? 0);
        const progressAt = Date.parse(flow?.stepStartedAt ?? flow?.lastProgressAt ?? flow?.startedAt ?? "");
        const stale = flow?.status === "running" && staleAfterMs > 0 && Number.isFinite(progressAt) && Date.now() - progressAt >= staleAfterMs;
        violate(`flow:${name}`, flow
          ? `${stale ? "flow stalled" : `flow ended as "${flow.status}"`} at "${flow.currentStep ?? flow.failure?.label ?? flow.lastCompletedStep ?? "before first step"}"${stale ? `; no progress for at least ${staleAfterMs} ms` : ""}; expected completed with every step passed`
          : `no incremental flow journal for "${name}"; the journey may not have started or may have stopped before evidence was saved`);
      }
    }
  }
}

// Business rules: billing, commission, payout, refund, quota, provisioning,
// signature, payment gateway callbacks, and so on.
if (coverage.businessRules !== undefined) {
  const rules = Array.isArray(coverage.businessRules)
    ? Object.fromEntries(coverage.businessRules.map((name) => [name, 1]))
    : Object.fromEntries(
        Object.entries(coverage.businessRules ?? {}).map(([name, value]) => [name, typeof value === "number" ? value : Number(value?.min ?? 1)]),
      );
  for (const [name, min] of Object.entries(rules)) {
    const count = countWithTag(`rule:${name}`);
    const area = `rule:${name}`;
    row(area, `at least ${min}`, count, count >= min);
    if (count < min) violate(area, `${count} passing check(s) tagged rule:${name}, expected at least ${min}; the business rule is unverified`);
  }
}

// Boundary probes: invariants, races, rate limits, destructive probes.
if (coverage.probes !== undefined) {
  const probes = Array.isArray(coverage.probes)
    ? Object.fromEntries(coverage.probes.map((kind) => [kind, 1]))
    : Object.fromEntries(
        Object.entries(coverage.probes ?? {}).map(([kind, value]) => [kind, typeof value === "number" ? value : Number(value?.min ?? 1)]),
      );
  for (const [kind, min] of Object.entries(probes)) {
    const count = countWithTag(`probe:${kind}`);
    const area = `probe:${kind}`;
    row(area, `at least ${min}`, count, count >= min);
    if (count < min) violate(area, `${count} passing probe(s) tagged probe:${kind}, expected at least ${min}; the probe category is missing`);
  }
}

// Performance: endpoint count, sample count, and a measured amplified run.
if (coverage.performance !== undefined) {
  const config = coverage.performance ?? {};
  const perf = evidence.performance ?? {};
  const names = Object.keys(perf);
  const minEndpoints = Number(config.minEndpoints ?? 1);
  const minSamples = config.minSamples !== undefined ? Number(config.minSamples) : null;

  const countOk = names.length >= minEndpoints;
  row("(performance)", `at least ${minEndpoints} endpoint(s)`, names.length, countOk);
  if (!countOk) violate("(performance)", `only ${names.length} endpoint(s) measured, expected at least ${minEndpoints}; the performance pass is too narrow`);

  for (const wanted of config.requiredEndpoints ?? []) {
    const found = names.some((name) => name === wanted || String(perf[name]?.path ?? "") === wanted);
    row(`perf:${wanted}`, "measured", found ? "measured" : null, found);
    if (!found) violate(`perf:${wanted}`, `required endpoint not measured: ${wanted}`);
  }

  if (minSamples !== null) {
    for (const name of names) {
      const actual = Number(perf[name]?.samples ?? 0);
      const ok = Number.isFinite(actual) && actual >= minSamples;
      row(`samples:${name}`, `at least ${minSamples}`, Number.isFinite(actual) ? actual : null, ok);
      if (!ok) violate(`samples:${name}`, `${perf[name]?.samples ?? 0} sample(s), expected at least ${minSamples}; a p95 from too few samples is not stable`);
    }
  }

  if (config.requireAmplified) {
    const scaledLabel = config.scaledEvidence ?? "tmp/e2e/hasil-scaled.json";
    const scaledPath = resolve(scaledLabel);
    if (!existsSync(scaledPath)) {
      row("(amplified)", "measured amplified evidence", null, false);
      violate("(amplified)", `amplified evidence not found: ${scaledLabel}; a projection from the staging dataset is not a measurement`);
    } else {
      const scaled = JSON.parse(readFileSync(scaledPath, "utf8"));
      const scaledPerf = scaled.performance ?? {};
      const scaledNames = Object.keys(scaledPerf);
      let allOk = scaledNames.length >= minEndpoints;
      if (!allOk) violate("(amplified)", `only ${scaledNames.length} endpoint(s) in the amplified evidence, expected at least ${minEndpoints}`);
      const missing = names.filter((name) => !scaledPerf[name]);
      if (missing.length > 0) {
        allOk = false;
        violate("(amplified)", `${missing.length} endpoint(s) missing from the amplified evidence: ${missing.slice(0, 6).join(", ")}`);
      }
      if (minSamples !== null) {
        for (const name of names) {
          if (!scaledPerf[name]) continue;
          const actual = Number(scaledPerf[name]?.samples ?? 0);
          if (!(actual >= minSamples)) {
            allOk = false;
            violate(`amplified-samples:${name}`, `${scaledPerf[name]?.samples ?? 0} sample(s) at the amplified dataset, expected at least ${minSamples}`);
          }
        }
      }
      const baseRows = Number(evidence.dataset?.rows);
      const scaledRows = Number(scaled.dataset?.rows);
      const minGrowthFactor = Number(config.minGrowthFactor ?? 10);
      const datasetOk =
        Number.isFinite(baseRows) &&
        baseRows > 0 &&
        Number.isFinite(scaledRows) &&
        scaledRows >= baseRows * minGrowthFactor;
      if (!datasetOk) {
        allOk = false;
        violate(
          "(amplified dataset)",
          `dataset row counts do not prove amplification: base=${evidence.dataset?.rows ?? "missing"}, scaled=${scaled.dataset?.rows ?? "missing"}, required scaled >= base x${minGrowthFactor}`,
        );
      }
      row("(amplified)", `same endpoints/samples and dataset >= ${minGrowthFactor}x`, `${scaledNames.length} endpoint(s), rows ${scaledRows || "missing"}`, allOk);
    }
  }
}

// Required ordered-pass steps: a skipped production build cannot pass.
if (coverage.requiredSteps !== undefined) {
  const wanted = Array.isArray(coverage.requiredSteps) ? coverage.requiredSteps : [];
  const manifestPath = resolve(args.manifest);
  if (wanted.length > 0 && !existsSync(manifestPath)) {
    row("(steps)", "run manifest with required steps", null, false);
    violate("(steps)", `run manifest not found: ${args.manifest}; required steps ${wanted.join(", ")} cannot be proven`);
  } else if (wanted.length > 0) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const steps = new Map((manifest.steps ?? []).map((step) => [step.name, step]));
    for (const name of wanted) {
      const step = steps.get(name);
      let pass = Boolean(step) && step.status === 0 && (step.problems ?? []).length === 0;
      let detail = "";
      if (!step) detail = "missing from the run manifest; the step was skipped or the run stopped before it";
      else if ((step.problems ?? []).length > 0) detail = `has problems: ${step.problems.join("; ")}`;
      else if (step.status !== 0) detail = `exited ${step.status}${step.allowFailure ? " (allowFailure is not a passing build)" : ""}`;
      const area = `step:${name}`;
      row(area, "ran and exited 0", step ? step.status : null, pass);
      if (!pass) violate(area, detail);
    }
  }
}

const passedRows = rows.filter((entry) => entry.pass).length;
const summary = {
  generatedAt: new Date().toISOString(),
  evidence: args.evidence,
  coverage: args.coverage,
  totals: { checks: totalChecks, declaredAreas: Object.keys(declared).length, evidenceAreas: evidenceAreas.size, rules: rows.length, violations: violations.length },
  rows,
  violations,
};
if (args.json) {
  mkdirSync(dirname(args.json), { recursive: true });
  writeFileSync(args.json, JSON.stringify(summary, null, 2));
  console.log(`json: ${args.json}`);
}

console.log(`\n${passedRows}/${rows.length} declared requirements covered, ${totalChecks} checks, ${violations.length} violation(s)`);
if (violations.length > 0) process.exitCode = 1;
