#!/usr/bin/env node
// Fail when the screenshot gallery does not belong to the frozen tree.
//
//   node scripts/check-gallery.mjs --freeze tmp/e2e/freeze.json \
//     --shots docs/screenshots/run-01 --json tmp/e2e/gallery.json
//
// Standalone companion to freeze.mjs --shots and the report builder: it
// reads an existing freeze manifest and never rewrites it, so it can run at
// any point after the screenshots exist — including in CI, where the
// manifest and the gallery are separate artifacts. Every image under
// --shots (searched recursively) must be newer than the freeze, and the
// gallery must hold at least --min-count images (default 1): an empty or
// short gallery fails instead of passing on zero checks. --allow-stale and
// --allow-empty downgrade the matching violation to a warning.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

function parseArgs(argv) {
  const args = { freeze: "tmp/e2e/freeze.json", shots: "", minCount: 1, allowStale: false, allowEmpty: false, json: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--freeze") args.freeze = argv[++index];
    else if (arg === "--shots") args.shots = argv[++index];
    else if (arg === "--min-count") args.minCount = Number(argv[++index]);
    else if (arg === "--allow-stale") args.allowStale = true;
    else if (arg === "--allow-empty") args.allowEmpty = true;
    else if (arg === "--json") args.json = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/check-gallery.mjs --shots dir [--freeze tmp/e2e/freeze.json] [--min-count N] [--allow-stale] [--allow-empty] [--json file]");
      process.exit(0);
    }
  }
  if (!args.shots) throw new Error("--shots is required");
  if (!Number.isInteger(args.minCount) || args.minCount < 0) throw new Error("--min-count must be a non-negative integer");
  return args;
}

function collectImages(dir, base, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectImages(full, base, out);
    else if (entry.isFile() && /\.(png|jpe?g|webp|gif|avif)$/i.test(entry.name)) {
      out.push({ rel: relative(base, full).replaceAll("\\", "/"), mtimeMs: statSync(full).mtimeMs });
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const violations = [];
const warnings = [];
const images = [];
let manifest = null;
let frozenAt = Number.NaN;

if (!existsSync(resolve(args.freeze))) {
  violations.push(`freeze manifest not found: ${args.freeze}`);
} else {
  manifest = JSON.parse(readFileSync(resolve(args.freeze), "utf8"));
  frozenAt = Date.parse(manifest.generatedAt);
  if (!Number.isFinite(frozenAt)) violations.push(`freeze manifest has no valid generatedAt: ${manifest.generatedAt}`);
}

const shotsDir = resolve(args.shots);
if (!existsSync(shotsDir)) {
  violations.push(`shots directory not found: ${args.shots}`);
} else if (Number.isFinite(frozenAt)) {
  for (const image of collectImages(shotsDir, shotsDir)) {
    const stale = image.mtimeMs < frozenAt;
    images.push({ path: image.rel, mtime: new Date(image.mtimeMs).toISOString(), stale });
    if (stale) {
      const text = `${image.rel} (${new Date(image.mtimeMs).toISOString()}) is older than the freeze (${manifest.generatedAt})`;
      if (args.allowStale) warnings.push(text);
      else violations.push(`stale screenshot: ${text}`);
    }
  }
  const minimum = args.allowEmpty ? 0 : args.minCount;
  if (images.length < minimum) {
    violations.push(`gallery holds ${images.length} image(s), below the minimum ${minimum}; retake the screenshots after the freeze`);
  }
}

for (const warning of warnings) console.log(`WARN  ${warning}`);
for (const violation of violations) console.log(`FAIL  ${violation}`);
const staleCount = images.filter((image) => image.stale).length;
if (violations.length === 0) {
  console.log(`PASS  gallery ${args.shots}: ${images.length} image(s) newer than the freeze (${manifest?.generatedAt ?? "?"})`);
}

const payload = {
  generatedAt: new Date().toISOString(),
  freeze: manifest ? { treeHash: manifest.treeHash ?? null, fileCount: manifest.fileCount ?? null, generatedAt: manifest.generatedAt ?? null } : null,
  shots: args.shots,
  totals: { images: images.length, stale: staleCount, minCount: args.allowEmpty ? 0 : args.minCount, violations: violations.length, warnings: warnings.length },
  images,
  violations,
  warnings,
};
if (args.json) {
  mkdirSync(dirname(resolve(args.json)), { recursive: true });
  writeFileSync(resolve(args.json), JSON.stringify(payload, null, 2));
  console.log(`json: ${args.json}`);
}

console.log(`\n${images.length} image(s), ${staleCount} stale, ${violations.length} violation(s)`);
if (violations.length > 0) process.exitCode = 1;
