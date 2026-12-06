#!/usr/bin/env node
// Database integrity checks. Each check runs a trusted local command and
// compares the last number in its output with an expectation.
//
//   node scripts/db-integrity.mjs --checks .e2e/db-checks.json --out tmp/e2e/db.json
//
// Checks file:
//   {
//     "checks": [
//       { "name": "orphan votes", "command": "sqlite3 data/app.db \"SELECT COUNT(*) FROM votes WHERE voter_id NOT IN (SELECT id FROM voters)\"", "equals": 0 },
//       { "name": "negative stock", "command": "psql \"$DATABASE_URL\" -Atc \"SELECT COUNT(*) FROM stock WHERE qty < 0\"", "max": 0 }
//     ]
//   }
//
// The command comes from the project adapter. Run it only on a local copy, and
// review the file before executing it.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { checks: ".e2e/db-checks.json", out: "tmp/e2e/db.json", timeout: 30000 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--checks") args.checks = argv[++index];
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--timeout") args.timeout = Number(argv[++index]);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/db-integrity.mjs --checks file [--out file] [--timeout ms]");
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.checks, "utf8"));
const results = [];

for (const check of config.checks ?? []) {
  const started = Date.now();
  const result = spawnSync(check.command, {
    shell: true,
    encoding: "utf8",
    timeout: args.timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}`.trim();
  const numbers = output.match(/-?\d+(?:\.\d+)?/g) ?? [];
  const value = numbers.length > 0 ? Number(numbers.at(-1)) : null;
  const violations = [];

  if (result.status !== 0) violations.push(`command exited ${result.status}`);
  if (check.equals !== undefined && value !== check.equals) violations.push(`expected ${check.equals}, got ${value}`);
  if (check.min !== undefined && (value === null || value < check.min)) violations.push(`minimum ${check.min}, got ${value}`);
  if (check.max !== undefined && (value === null || value > check.max)) violations.push(`maximum ${check.max}, got ${value}`);
  if (check.contains !== undefined && !output.includes(String(check.contains))) violations.push(`output does not contain ${check.contains}`);
  if (violations.length === 0 && value === null && check.equals === undefined && check.min === undefined && check.max === undefined && check.contains === undefined) {
    violations.push("no number in the output");
  }

  results.push({
    name: check.name ?? check.command,
    command: check.command,
    value,
    expectation: {
      ...(check.equals !== undefined ? { equals: check.equals } : {}),
      ...(check.min !== undefined ? { min: check.min } : {}),
      ...(check.max !== undefined ? { max: check.max } : {}),
      ...(check.contains !== undefined ? { contains: check.contains } : {}),
    },
    pass: violations.length === 0,
    violations,
    output: output.slice(0, 300),
    ms: Date.now() - started,
  });
  console.log(`${violations.length === 0 ? "PASS" : "FAIL"}  ${results.at(-1).name}  value=${value}${violations.length ? `  ${violations.join(", ")}` : ""}`);
}

const failed = results.filter((row) => !row.pass);
const payload = {
  generatedAt: new Date().toISOString(),
  totals: { checks: results.length, passed: results.length - failed.length, failed: failed.length },
  checks: results,
};
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(payload, null, 2));
console.log(`\n${payload.totals.passed}/${payload.totals.checks} database checks passed`);
console.log(`evidence: ${args.out}`);
if (failed.length > 0) process.exit(1);
