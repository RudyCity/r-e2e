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
//
// A destructive suite needs the dataset rebuilt between repeats:
//
//   node scripts/stability.mjs --repeat 3 \
//     --before "bun run db:reset" --after "bun run scripts/cleanup.ts" -- ...
//
// --before runs once before every repeat, --after once after every repeat
// (also when the repeat failed). Their exit codes are reported and a failing
// hook makes the stability run fail.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { repeat: 5, evidence: "", out: "tmp/e2e/stability.json", timeout: 300000, before: "", after: "", command: [] };
  const separator = argv.indexOf("--");
  const own = separator >= 0 ? argv.slice(0, separator) : argv;
  args.command = separator >= 0 ? argv.slice(separator + 1) : [];
  for (let index = 0; index < own.length; index += 1) {
    const arg = own[index];
    if (arg === "--repeat") args.repeat = Number(own[++index]);
    else if (arg === "--evidence") args.evidence = own[++index];
    else if (arg === "--out") args.out = own[++index];
    else if (arg === "--before") args.before = own[++index];
    else if (arg === "--after") args.after = own[++index];
    else if (arg === "--timeout") args.timeout = Number(own[++index]);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/stability.mjs --repeat N [--evidence pattern] [--before cmd] [--after cmd] [--out file] -- <command...>");
      process.exit(0);
    }
  }
  if (args.command.length === 0) throw new Error("a command is required after --");
  return args;
}

function key(check) {
  return `${check.area ?? "general"} :: ${check.label}`;
}

function hook(command, index, timeout) {
  if (!command) return { status: 0 };
  const result = spawnSync(command, {
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    encoding: "utf8",
    env: { ...process.env, E2E_RUN_INDEX: String(index) },
  });
  return { status: result.status ?? 1, timedOut: Boolean(result.error?.code === "ETIMEDOUT"), tail: `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-300) };
}

const args = parseArgs(process.argv.slice(2));
const runs = [];
const observations = new Map();

for (let index = 0; index < args.repeat; index += 1) {
  const before = hook(args.before, index, args.timeout);
  if (before.status !== 0) {
    runs.push({ index, status: before.status, before, tail: before.tail });
    console.log(`run ${index + 1}/${args.repeat}: before hook failed (${before.status})`);
    continue;
  }
  const evidencePath = args.evidence ? args.evidence.replaceAll("{i}", String(index)) : "";
  const result = spawnSync(args.command[0], args.command.slice(1), {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: args.timeout,
    encoding: "utf8",
    env: { ...process.env, E2E_RUN_INDEX: String(index) },
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const after = hook(args.after, index, args.timeout);
  runs.push({
    index,
    status: result.status,
    timedOut: Boolean(result.error?.code === "ETIMEDOUT"),
    before,
    after,
    tail: output.slice(-300),
  });
  if (after.status !== 0) console.log(`run ${index + 1}/${args.repeat}: after hook failed (${after.status})`);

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
  console.log(`run ${index + 1}/${args.repeat}: exit ${result.status}${args.before ? ` (reset ok)` : ""}`);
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
const badHooks = runs.filter((run) => (run.before && run.before.status !== 0) || (run.after && run.after.status !== 0));
const totals = {
  runs: runs.length,
  badRuns: badRun.length,
  badHooks: badHooks.length,
  checks: checks.length,
  flaky: flaky.length,
  failing: failing.length,
};
const payload = { generatedAt: new Date().toISOString(), command: args.command, before: args.before || null, after: args.after || null, evidence: args.evidence, totals, runs, checks };

mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(payload, null, 2));
for (const check of flaky) console.log(`FLAKY   ${check.id}  pass=${check.passCount} fail=${check.failCount}`);
for (const check of failing) console.log(`FAILING ${check.id}  pass=0 fail=${check.failCount}`);
console.log(`\nruns ${runs.length}, bad ${badRun.length}, bad hooks ${badHooks.length}, flaky ${flaky.length}, failing ${failing.length}`);
console.log(`evidence: ${args.out}`);
if (badRun.length > 0 || badHooks.length > 0 || flaky.length > 0 || failing.length > 0) process.exit(1);

