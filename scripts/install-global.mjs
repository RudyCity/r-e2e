#!/usr/bin/env node
// Install this skill into the global agent skills directory.
//
//   node scripts/install-global.mjs
//   node scripts/install-global.mjs --force
//   node scripts/install-global.mjs --dir /custom/skills/r-e2e
//
// Default target: ~/.agents/skills/r-e2e
// The source is the skill folder that contains this script. Git metadata,
// node_modules, tmp, and build output are not copied.

import { cpSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
  const args = { dir: "", force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") args.dir = argv[++index];
    else if (arg === "--force") args.force = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/install-global.mjs [--dir path] [--force]");
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = resolve(args.dir || join(homedir(), ".agents", "skills", "r-e2e"));

if (target === source) throw new Error("source and target are the same folder");
if (target.startsWith(source + sep)) throw new Error("target cannot be inside the source folder");
if (!existsSync(join(source, "SKILL.md"))) throw new Error(`SKILL.md not found in ${source}`);

if (existsSync(target)) {
  if (!args.force) {
    throw new Error(`target already exists: ${target}. Pass --force to replace it.`);
  }
  rmSync(target, { recursive: true, force: true });
}

cpSync(source, target, {
  recursive: true,
  force: true,
  filter: (path) => !/(^|[\\/])(\.git|node_modules|tmp|dist|build)([\\/]|$)/.test(path),
});

function countFiles(dir) {
  let total = 0;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    total += statSync(full).isDirectory() ? countFiles(full) : 1;
  }
  return total;
}

console.log(`installed ${countFiles(target)} files`);
console.log(`target: ${target}`);
