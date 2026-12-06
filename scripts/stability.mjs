#!/usr/bin/env node
// Repeat a command and report checks that flip between pass and fail.
//
//   node scripts/stability.mjs --repeat 10 \
//     --evidence "tmp/stability/run-{i}.json" -- \
//     node scripts/example-matrix.mjs
//
// A check that passes in one run and fails in another is flaky. A check that
// fails in every run is failing. The evidence file is optional; without it the
// wrapper only compares command exit codes.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { repeat: 5, evidence: "", out: "tmp/e2e/stability.json", timeout: 300000, command: [] };
  const separator = argv.indexOf("--");
  const own = separator >= 0 ? argv.slice(0, separator) : argv;
  args.command = separator >= 0 ? argv.slice(separator + 1) : [];
  for (let index = 0; index < own.length; index += 1) {
    const arg = own[index];
    if (arg === "--repeat") args.repeat = Number(own[++index]);
    else if (arg === "--evidence") args.evidence = own[++index];
    else if (arg === "--out") args.out = own[++index];
    else if (arg === "--timeout") args.timeout = Number(own[++index]);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/stability.mjs --repeat N [--evidence pattern] [--out file] -- <command...>");
      process.exit(0);
    }
  }
  if (args.command.length === 0) throw new Error("a command is required after --");
  return args;
}

function key(check) {
  return `${check.area ?? "general"} :: ${check.label}`;
}

const args = parseArgs(process.argv.slice(2));
const runs = [];
const observations = new Map();

for (let index = 0; index < args.repeat; index += 1) {
  const evidencePath = args.evidence ? args.evidence.replaceAll("{i}", String(index)) : "";
  const result = spawnSync(args.command[0], args.command.slice(1), {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: args.timeout,
    encoding: "utf8",
    env: { ...process.env, E2E_RUN_INDEX: String(index) },
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  runs.push({ index, status: result.status, timedOut: Boolean(result.error?.code === "ETIMEDOUT"), tail: output.slice(-300) });

  if (evidencePath && existsSync(evidencePath)) {
    try {
      const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
      for (const check of evidence.checks ?? []) {
        if (typeof check.pass !== "boolean") continue;
        const id = key(check);
        const entry = observations.get(id) ?? { id, passes: [], fails: [] };
        if (check.pass) entry.passes.push(index);
        else entry.fails.push(index);
        observations.set(id, entry);
      }
    } catch {
      // The run itself is already reported; an unreadable evidence file is a warning.
    }
  }
  console.log(`run ${index + 1}/${args.repeat}: exit ${result.status}`);
}

const checks = [...observations.values()].map((entry) => ({
  id: entry.id,
  passCount: entry.passes.length,
  failCount: entry.fails.length,
  status:
    entry.fails.length === 0
      ? "stable-pass"
      : entry.passes.length === 0
        ? "stable-fail"
        : "flaky",
}));
const flaky = checks.filter((check) => check.status === "flaky");
const failing = checks.filter((check) => check.status === "stable-fail");
const badRun = runs.filter((run) => run.status !== 0);
const totals = {
  runs: runs.length,
  badRuns: badRun.length,
  checks: checks.length,
  flaky: flaky.length,
  failing: failing.length,
};
const payload = { generatedAt: new Date().toISOString(), command: args.command, evidence: args.evidence, totals, runs, checks };

mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(payload, null, 2));
for (const check of flaky) console.log(`FLAKY   ${check.id}  pass=${check.passCount} fail=${check.failCount}`);
for (const check of failing) console.log(`FAILING ${check.id}  pass=0 fail=${check.failCount}`);
console.log(`\nruns ${runs.length}, bad ${badRun.length}, flaky ${flaky.length}, failing ${failing.length}`);
console.log(`evidence: ${args.out}`);
if (badRun.length > 0 || flaky.length > 0 || failing.length > 0) process.exit(1);
