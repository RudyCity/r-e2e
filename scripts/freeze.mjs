#!/usr/bin/env node
// Freeze the tree before a run and prove the evidence belongs to it.
//
//   node scripts/freeze.mjs --root . --config .e2e/freeze.json --out tmp/e2e/freeze.json
//   node scripts/freeze.mjs --compare tmp/e2e/freeze.json        # did the tree move?
//   node scripts/freeze.mjs --compare tmp/e2e/freeze.json --shots docs/screenshots/run
//
// The manifest holds a sha256 per source file and one tree hash, plus the git
// HEAD when the tree is a checkout. A run that starts from a freeze and finds a
// different hash later was measured while the tree was moving.
//
// Screenshot check: every image in --shots (searched recursively) must be
// newer than the freeze being compared against. A gallery captured before
// the code was frozen does not describe the build. An empty shots directory
// fails unless --allow-empty-shots is given: zero images checked is not a
// pass. With --compare, the previous manifest is read before the new one is
// written, so comparing against the default out path compares the tree with
// the freeze that was actually taken, not with itself.
//
// Config (optional):
//   {
//     "include": ["server", "web/src", "shared", "db", "scripts", "package.json"],
//     "exclude": ["node_modules", "dist", "tmp", "data", "docs/screenshots"]
//   }

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const DEFAULT_INCLUDE = ["."];
const DEFAULT_EXCLUDE = [".git", "node_modules", "dist", "build", ".next", "coverage", "tmp", "data", "vendor"];

function parseArgs(argv) {
  const args = {
    root: ".",
    config: ".e2e/freeze.json",
    out: "tmp/e2e/freeze.json",
    compare: "",
    shots: "",
    json: "",
    failOnChange: false,
    allowStaleShots: false,
    allowEmptyShots: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--root") args.root = next();
    else if (arg === "--config") args.config = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--compare") args.compare = next();
    else if (arg === "--shots") args.shots = next();
    else if (arg === "--json") args.json = next();
    else if (arg === "--fail-on-change") args.failOnChange = true;
    else if (arg === "--allow-stale-shots") args.allowStaleShots = true;
    else if (arg === "--allow-empty-shots") args.allowEmptyShots = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/freeze.mjs [--root .] [--config .e2e/freeze.json] [--out file] [--compare previous.json] [--shots dir] [--fail-on-change] [--allow-stale-shots] [--allow-empty-shots]");
      process.exit(0);
    }
  }
  return args;
}

function loadConfig(path) {
  if (!existsSync(path)) return { include: DEFAULT_INCLUDE, exclude: DEFAULT_EXCLUDE };
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  return {
    include: Array.isArray(parsed.include) && parsed.include.length > 0 ? parsed.include : DEFAULT_INCLUDE,
    exclude: Array.isArray(parsed.exclude) ? parsed.exclude : DEFAULT_EXCLUDE,
  };
}

function excluded(relPath, patterns) {
  const normalized = relPath.replaceAll("\\", "/");
  return patterns.some((pattern) => {
    const wanted = String(pattern).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
    if (!wanted) return false;
    if (wanted.includes("*")) {
      const source = wanted.split("*").map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join(".*");
      return new RegExp(`(^|/)${source}($|/)`).test(normalized);
    }
    return normalized === wanted || normalized.startsWith(`${wanted}/`) || normalized.includes(`/${wanted}/`) || normalized.endsWith(`/${wanted}`);
  });
}

function collect(root, include, exclude, files) {
  for (const entry of include) {
    const full = resolve(root, entry);
    if (!existsSync(full)) continue;
    const info = statSync(full);
    if (info.isFile()) {
      const rel = relative(root, full).replaceAll("\\", "/");
      if (!excluded(rel, exclude)) files.add(rel);
      continue;
    }
    walk(root, full, exclude, files);
  }
}

function walk(root, dir, exclude, files) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    const rel = relative(root, full).replaceAll("\\", "/");
    if (excluded(rel, exclude)) continue;
    if (entry.isDirectory()) {
      walk(root, full, exclude, files);
      continue;
    }
    if (!entry.isFile()) continue;
    if (statSync(full).size > 4 * 1024 * 1024) continue;
    files.add(rel);
  }
}

function collectImages(dir, base, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectImages(full, base, out);
    else if (entry.isFile() && /\.(png|jpe?g|webp|gif|avif)$/i.test(entry.name)) {
      out.push({ name: entry.name, rel: relative(base, full).replaceAll("\\", "/"), mtime: statSync(full).mtimeMs });
    }
  }
  return out;
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function gitHead(root) {
  const result = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 });
  if (result.status !== 0) return null;
  return String(result.stdout ?? "").trim() || null;
}

const args = parseArgs(process.argv.slice(2));
const root = resolve(args.root);
// Read the previous manifest before the new one overwrites it. Comparing
// against the default out path must compare with the freeze that was taken,
// not with the file this run just wrote.
const before = args.compare ? JSON.parse(readFileSync(resolve(args.compare), "utf8")) : null;
const config = loadConfig(resolve(args.config));
const files = new Set();
collect(root, config.include, config.exclude, files);
const sorted = [...files].sort();
const hashes = {};
for (const rel of sorted) hashes[rel] = hashFile(join(root, rel));
const treeHash = createHash("sha256").update(sorted.map((rel) => `${rel}:${hashes[rel]}`).join("\n")).digest("hex");

const manifest = {
  generatedAt: new Date().toISOString(),
  root,
  gitHead: gitHead(root),
  include: config.include,
  exclude: config.exclude,
  fileCount: sorted.length,
  treeHash,
  files: hashes,
};
mkdirSync(dirname(resolve(args.out)), { recursive: true });
writeFileSync(resolve(args.out), JSON.stringify(manifest, null, 2));
console.log(`froze ${sorted.length} files, tree ${treeHash.slice(0, 16)} -> ${args.out}`);
if (manifest.gitHead) console.log(`git HEAD ${manifest.gitHead.slice(0, 12)}`);

let failed = false;

if (args.shots) {
  const shotsDir = resolve(args.shots);
  // With --compare the gallery must be newer than the freeze that was taken,
  // not newer than this verification run.
  const reference = before ?? manifest;
  const frozenAt = Date.parse(reference.generatedAt);
  if (!existsSync(shotsDir)) {
    console.log(`FAIL  shots directory not found: ${shotsDir}`);
    failed = true;
  } else if (!Number.isFinite(frozenAt)) {
    console.log(`FAIL  freeze manifest has no valid generatedAt: ${reference.generatedAt}`);
    failed = true;
  } else {
    const images = collectImages(shotsDir, shotsDir);
    const stale = images.filter((image) => image.mtime < frozenAt);
    console.log(`screenshots: ${images.length} checked against the freeze (${reference.generatedAt})`);
    if (images.length === 0 && !args.allowEmptyShots) {
      console.log("FAIL  shots directory contains no images; an empty gallery cannot describe the frozen tree (or pass --allow-empty-shots)");
      failed = true;
    }
    if (stale.length > 0) {
      for (const image of stale.slice(0, 20)) console.log(`STALE  ${image.rel}  ${new Date(image.mtime).toISOString()} < ${reference.generatedAt}`);
      console.log(`${stale.length} screenshot(s) older than the freeze; retake them after the code stops moving`);
      if (!args.allowStaleShots) failed = true;
    }
  }
}

if (args.compare) {
  const beforeFiles = before.files ?? {};
  const added = Object.keys(hashes).filter((rel) => !(rel in beforeFiles));
  const removed = Object.keys(beforeFiles).filter((rel) => !(rel in hashes));
  const modified = Object.keys(hashes).filter((rel) => rel in beforeFiles && hashes[rel] !== beforeFiles[rel]);
  const changed = added.length + removed.length + modified.length;
  console.log(`\ncompared to ${args.compare}`);
  console.log(`  tree ${String(before.treeHash ?? "").slice(0, 16)} -> ${treeHash.slice(0, 16)}`);
  for (const rel of added.slice(0, 20)) console.log(`  ADDED     ${rel}`);
  for (const rel of removed.slice(0, 20)) console.log(`  REMOVED   ${rel}`);
  for (const rel of modified.slice(0, 20)) console.log(`  MODIFIED  ${rel}`);
  console.log(`  ${added.length} added, ${removed.length} removed, ${modified.length} modified`);
  if (changed > 0 && (args.failOnChange || args.shots)) {
    console.log("the tree moved after the freeze; the evidence does not cover the current tree");
    failed = true;
  }
}

if (args.json) {
  writeFileSync(resolve(args.json), JSON.stringify({ ...manifest, generatedAt: manifest.generatedAt }, null, 2));
}
if (failed) process.exit(1);
