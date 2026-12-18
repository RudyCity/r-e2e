#!/usr/bin/env node
// Run the whole verification in one ordered pass and keep a manifest.
//
//   node scripts/run.mjs --config .e2e/run.json
//   node scripts/run.mjs --config .e2e/run.json --only typecheck,api
//   node scripts/run.mjs --list
//
// The project adapter writes .e2e/run.json; the skill supplies the semantics:
// a step runs a command, optionally waits for a background server, reads an
// evidence file, and compares a few numbers. The pass stops at the first
// failure unless --keep-going is passed, writes one log per step, and records
// status, duration, evidence totals, and artefacts in tmp/e2e/run-manifest.json.
//
// Step fields:
//   name         label, unique
//   command      shell command
//   cwd          working directory (default: process cwd)
//   env          extra environment variables
//   timeoutMs    foreground timeout (default 600000)
//   background   keep the process alive and continue (servers)
//   ready        { url, timeoutMs } or { logPattern, timeoutMs }
//   stopAtEnd    kill a background process when the run ends (default true)
//   allowFailure the step may exit non-zero without failing the run
//   evidence     JSON file to read after the step
//   expect       { "dot.path": value } equality, or { "dot.path": { min, max } }
//   artifacts    directory whose files are counted in the manifest

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function parseArgs(argv) {
  const args = { config: ".e2e/run.json", only: "", from: "", keepGoing: false, list: false, out: "tmp/e2e/run-manifest.json", logs: "tmp/e2e/run" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--config") args.config = next();
    else if (arg === "--only") args.only = next();
    else if (arg === "--from") args.from = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--logs") args.logs = next();
    else if (arg === "--keep-going") args.keepGoing = true;
    else if (arg === "--list") args.list = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/run.mjs [--config .e2e/run.json] [--only a,b] [--from step] [--keep-going] [--list] [--out file] [--logs dir]");
      process.exit(0);
    }
  }
  return args;
}

function dotGet(object, path) {
  return String(path)
    .split(".")
    .reduce((value, key) => (value === undefined || value === null ? undefined : value[key]), object);
}

function compareExpect(value, expected, path) {
  if (expected && typeof expected === "object" && !Array.isArray(expected)) {
    const problems = [];
    if ("min" in expected && !(Number(value) >= Number(expected.min))) problems.push(`${path}=${value} is below min ${expected.min}`);
    if ("max" in expected && !(Number(value) <= Number(expected.max))) problems.push(`${path}=${value} is above max ${expected.max}`);
    if ("equals" in expected && value !== expected.equals) problems.push(`${path}=${JSON.stringify(value)} !== ${JSON.stringify(expected.equals)}`);
    return problems;
  }
  return value === expected ? [] : [`${path}=${JSON.stringify(value)} !== ${JSON.stringify(expected)}`];
}

async function waitForReady(step, logPath) {
  const ready = step.ready ?? {};
  const timeoutMs = Number(ready.timeoutMs ?? 60000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready.url) {
      try {
        const response = await fetch(ready.url, { signal: AbortSignal.timeout(3000) });
        if (response.status < 500) return { ok: true, detail: `ready ${ready.url} -> ${response.status}` };
      } catch {
        // still starting
      }
    }
    if (ready.logPattern) {
      try {
        const text = readFileSync(logPath, "utf8");
        if (new RegExp(ready.logPattern).test(text)) return { ok: true, detail: `log matched ${ready.logPattern}` };
      } catch {
        // log not written yet
      }
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  return { ok: false, detail: `not ready after ${timeoutMs} ms${ready.url ? ` (${ready.url})` : ""}${ready.logPattern ? ` (${ready.logPattern})` : ""}` };
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
    else child.kill("SIGTERM");
  } catch {
    // already gone
  }
}

function artifactCount(dir) {
  const full = resolve(dir);
  if (!existsSync(full)) return 0;
  let count = 0;
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(path, entry.name));
      else if (entry.isFile()) count += 1;
    }
  };
  walk(full);
  return count;
}

const args = parseArgs(process.argv.slice(2));
const configPath = resolve(args.config);
if (!existsSync(configPath)) throw new Error(`run config not found: ${configPath}`);
const config = JSON.parse(readFileSync(configPath, "utf8"));
const steps = (config.steps ?? []).filter((step) => step && step.name && step.command);
if (steps.length === 0) throw new Error("run config has no steps");

if (args.list) {
  for (const step of steps) console.log(`${step.name.padEnd(24)} ${step.command}`);
  process.exit(0);
}

let selected = steps;
if (args.only) {
  const wanted = new Set(args.only.split(",").map((value) => value.trim()).filter(Boolean));
  selected = steps.filter((step) => wanted.has(step.name));
  const missing = [...wanted].filter((name) => !steps.some((step) => step.name === name));
  if (missing.length > 0) throw new Error(`unknown step(s) in --only: ${missing.join(", ")}`);
}
if (args.from) {
  const index = steps.findIndex((step) => step.name === args.from);
  if (index < 0) throw new Error(`unknown --from step: ${args.from}`);
  selected = selected.filter((step) => steps.indexOf(step) >= index);
}

mkdirSync(resolve(args.logs), { recursive: true });
mkdirSync(dirname(resolve(args.out)), { recursive: true });

const background = new Set();
const records = [];
let failed = 0;
const startedAt = Date.now();

for (const step of selected) {
  const logPath = resolve(join(args.logs, `${String(records.length + 1).padStart(2, "0")}-${step.name}.log`));
  const record = {
    name: step.name,
    command: step.command,
    background: Boolean(step.background),
    allowFailure: Boolean(step.allowFailure),
    startedAt: new Date().toISOString(),
    status: null,
    durationMs: 0,
    log: logPath,
    evidence: null,
    problems: [],
  };
  const started = Date.now();
  console.log(`\n== ${step.name} == ${step.command}`);

  if (step.background) {
    // The server writes a log line per request. A foreground step runs through
    // spawnSync, which blocks this event loop, so a piped child would stall
    // once the pipe buffer fills and stop answering. Point the child straight
    // at the log file: the writes no longer depend on this process running.
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "");
    const logFd = openSync(logPath, "a");
    const child = spawn(step.command, {
      shell: true,
      cwd: step.cwd ? resolve(step.cwd) : undefined,
      env: { ...process.env, ...(step.env ?? {}) },
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
    });
    closeSync(logFd);
    const entry = { child, step };
    background.add(entry);
    const ready = await waitForReady(step, logPath);
    record.status = ready.ok ? 0 : 1;
    record.ready = ready.detail;
    if (!ready.ok) {
      record.problems.push(ready.detail);
      killTree(child);
      background.delete(entry);
    }
    console.log(`${ready.ok ? "ready" : "FAILED"}  ${ready.detail}`);
  } else {
    const log = openLog(logPath);
    const result = spawnSync(step.command, {
      shell: true,
      cwd: step.cwd ? resolve(step.cwd) : undefined,
      env: { ...process.env, ...(step.env ?? {}) },
      timeout: Number(step.timeoutMs ?? 600000),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    log(`${result.stdout ?? ""}${result.stderr ?? ""}`);
    if (result.error) record.problems.push(result.error.message);
    record.status = result.status ?? 1;
    if (record.status !== 0 && !step.allowFailure) {
      record.problems.push(`exit ${record.status}`);
      console.log(`FAILED  exit ${record.status}`);
      const tail = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/).slice(-8);
      for (const line of tail) console.log(`  ${line}`);
    } else if (record.status !== 0) {
      console.log(`ALLOWED  exit ${record.status}`);
    } else {
      console.log("ok");
    }
  }

  if (step.evidence) {
    const evidencePath = resolve(step.evidence);
    if (!existsSync(evidencePath)) {
      record.problems.push(`evidence missing: ${step.evidence}`);
    } else {
      try {
        const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
        record.evidence = { path: step.evidence, totals: evidence.totals ?? null };
        for (const [path, expected] of Object.entries(step.expect ?? {})) {
          record.problems.push(...compareExpect(dotGet(evidence, path), expected, path));
        }
      } catch (error) {
        record.problems.push(`evidence unreadable: ${error.message}`);
      }
    }
  }
  if (step.artifacts) {
    record.artifacts = {};
    for (const dir of step.artifacts) record.artifacts[dir] = artifactCount(dir);
  }

  record.durationMs = Date.now() - started;
  if (record.problems.length > 0) {
    record.status = record.status === 0 ? 1 : record.status;
    failed += 1;
    for (const problem of record.problems) console.log(`  problem: ${problem}`);
  } else if (record.status !== 0 && !step.allowFailure) {
    failed += 1;
  }
  records.push(record);

  if (record.problems.length > 0 && !args.keepGoing) {
    console.log(`\nstopping at ${step.name}; pass --keep-going to run the rest`);
    break;
  }
}

for (const entry of background) {
  if (entry.step.stopAtEnd === false) continue;
  killTree(entry.child);
}

const manifest = {
  generatedAt: new Date().toISOString(),
  config: args.config,
  durationMs: Date.now() - startedAt,
  totals: { steps: records.length, passed: records.filter((record) => record.problems.length === 0 && record.status === 0).length, failed },
  steps: records,
};
writeFileSync(resolve(args.out), JSON.stringify(manifest, null, 2));
console.log(`\n${manifest.totals.passed}/${manifest.totals.steps} steps passed, ${failed} failed`);
console.log(`manifest: ${args.out}`);
process.exit(failed > 0 ? 1 : 0);

function openLog(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return (chunk) => {
    try {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      writeFileSync(path, text, { flag: "a" });
    } catch {
      // logging must never break the run
    }
  };
}

