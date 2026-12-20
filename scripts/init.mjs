#!/usr/bin/env node
// Scaffold the project adapter (.e2e/) from the skill templates.
//
//   node scripts/init.mjs                  # into ./.e2e, never overwrites
//   node scripts/init.mjs --dir .e2e --force
//
// Existing files are skipped unless --force is given, so running init twice
// is safe and running it over hand-edited adapter files keeps the edits. The
// credentials stay out: templates hold environment variable names only.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TEMPLATES = [
  "PROJECT.md",
  "routes.json",
  "run.json",
  "freeze.json",
  "budgets.json",
  "coverage.json",
  "product-capabilities.json",
  "ui-api-coverage.json",
  "security-headers.json",
  "states.json",
  "shapes.json",
  "growth.json",
  "db-checks.json",
  "scan-allow.json",
];

function parseArgs(argv) {
  const args = { dir: ".e2e", force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") args.dir = argv[++index];
    else if (arg === "--force") args.force = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/init.mjs [--dir .e2e] [--force]");
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const templatesDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "templates");
const targetDir = resolve(args.dir);
if (targetDir === templatesDir) throw new Error("init: --dir cannot be the templates folder itself");
mkdirSync(targetDir, { recursive: true });

let created = 0;
let skipped = 0;
for (const name of TEMPLATES) {
  const source = join(templatesDir, name);
  if (!existsSync(source)) throw new Error(`init: template missing: ${source}`);
  const target = join(targetDir, name);
  const existed = existsSync(target);
  if (existed && !args.force) {
    skipped += 1;
    console.log(`SKIP      ${name} (already exists; --force overwrites)`);
    continue;
  }
  copyFileSync(source, target);
  created += 1;
  console.log(`${existed ? "OVERWRITE" : "CREATE"}  ${name}`);
}

console.log(`\n${created} file(s) written, ${skipped} skipped -> ${targetDir}`);
console.log("next: fill .e2e/PROJECT.md (variable names, never values), then run node scripts/run.mjs --config .e2e/run.json --list");
