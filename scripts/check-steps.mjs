#!/usr/bin/env node
// Prove that required ordered-pass steps actually ran and passed after the
// freeze. A production build that was skipped, allowed to fail, or left over
// from before the freeze is a violation, not a pass.
//
//   node scripts/check-steps.mjs --manifest tmp/e2e/run-manifest.json \
//     --require typecheck,build --freeze tmp/e2e/freeze.json \
//     --out tmp/e2e/steps.json
//
// Checks every required step:
//   - exists in the run manifest (not skipped, not cut off by a fail-fast stop),
//   - exited 0 with no problems (allowFailure does not excuse a required step),
//   - started after the freeze manifest was written, when --freeze is given,
//   - the whole manifest reports zero failed steps.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

function parseArgs(argv) {
  const args = { manifest: "tmp/e2e/run-manifest.json", require: [], freeze: "", out: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--manifest") args.manifest = argv[++index];
    else if (arg === "--require") {
      for (const name of String(argv[++index] ?? "").split(",")) {
        if (name.trim()) args.require.push(name.trim());
      }
    } else if (arg === "--freeze") args.freeze = argv[++index];
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/check-steps.mjs --manifest file --require typecheck,build [--freeze file] [--out file]");
      process.exit(0);
    }
  }
  if (args.require.length === 0) throw new Error("--require is required (comma-separated step names)");
  return args;
}

const args = parseArgs(process.argv.slice(2));
const violations = [];
const rows = [];

function row(name, expected, actual, pass, detail) {
  rows.push({ name, expected, actual, pass, detail: detail ?? null });
  if (pass) console.log(`PASS  ${name}  ${detail ?? actual}`);
  else {
    console.log(`FAIL  ${name}  ${detail ?? "step not proven"}`);
    violations.push({ step: name, detail: detail ?? "step not proven" });
  }
}

const manifestPath = resolve(args.manifest);
if (!existsSync(manifestPath)) {
  row("(manifest)", "run manifest exists", null, false, `run manifest not found: ${args.manifest}`);
} else {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const steps = new Map((manifest.steps ?? []).map((step) => [step.name, step]));
  let freezeAt = null;
  if (args.freeze) {
    const freezePath = resolve(args.freeze);
    if (!existsSync(freezePath)) {
      row("(freeze)", "freeze manifest exists", null, false, `freeze manifest not found: ${args.freeze}`);
    } else {
      const freeze = JSON.parse(readFileSync(freezePath, "utf8"));
      freezeAt = Date.parse(freeze.generatedAt ?? "");
      if (!Number.isFinite(freezeAt)) {
        row("(freeze)", "freeze manifest has generatedAt", null, false, "freeze manifest has no valid generatedAt");
        freezeAt = null;
      }
    }
  }

  for (const name of args.require) {
    const step = steps.get(name);
    if (!step) {
      row(name, "present in manifest and exited 0", null, false, "missing from the run manifest; the step was skipped or the run stopped before it");
      continue;
    }
    if ((step.problems ?? []).length > 0) {
      row(name, "present in manifest and exited 0", step.status ?? null, false, `reported problems: ${step.problems.join("; ")}`);
      continue;
    }
    if (step.status !== 0) {
      row(name, "present in manifest and exited 0", step.status ?? null, false, `exited ${step.status}${step.allowFailure ? " (allowFailure is not a passing build)" : ""}`);
      continue;
    }
    if (freezeAt !== null) {
      const startedAt = Date.parse(step.startedAt ?? "");
      if (!Number.isFinite(startedAt) || startedAt < freezeAt) {
        row(name, "started after the freeze", step.startedAt ?? null, false, `step started at ${step.startedAt ?? "unknown"} before the freeze at ${new Date(freezeAt).toISOString()}; rebuild after the freeze`);
        continue;
      }
    }
    row(name, "present in manifest and exited 0", step.status, true, `status 0, started ${step.startedAt ?? "unknown"}${freezeAt !== null ? " (after freeze)" : ""}`);
  }

  if (Number(manifest.totals?.failed ?? 0) > 0) {
    row("(manifest)", "0 failed steps", manifest.totals.failed, false, `the run manifest records ${manifest.totals.failed} failed step(s)`);
  } else {
    row("(manifest)", "0 failed steps", 0, true);
  }
}

const payload = {
  generatedAt: new Date().toISOString(),
  manifest: args.manifest,
  freeze: args.freeze || null,
  required: args.require,
  totals: { required: args.require.length, violations: violations.length },
  rows,
  violations,
};
if (args.out) {
  mkdirSync(dirname(resolve(args.out)), { recursive: true });
  writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2));
  console.log(`json: ${args.out}`);
}
console.log(`\n${rows.filter((entry) => entry.pass).length}/${rows.length} required step checks passed, ${violations.length} violation(s)`);
if (violations.length > 0) process.exit(1);
