#!/usr/bin/env node
// Visual regression: capture each route again and compare it pixel by pixel
// with a baseline sweep. Chrome is driven over the DevTools protocol, so the
// viewport, timezone, locale, colour scheme, and masks are under our control.
//
//   node scripts/visual-diff.mjs --base http://127.0.0.1:3000 \
//     --routes .e2e/routes.json --baseline tmp/shots/sweep-before \
//     --out tmp/e2e/visual.json --diff-dir tmp/e2e/diffs --sign-in
//
// Live regions make two honest captures differ. Declare them once in the route
// file ("visualMask": [".clock", ".count"]) or pass --mask; the rectangles are
// read from the current page and ignored in both images. --auto-mask captures
// the page twice and masks the tiles that moved between the two shots; it finds
// animations and spinners, not data that changed since the baseline. Refuse the
// latter with --data-cmd, which hashes the dataset and blocks a comparison
// across two datasets.
//
// The baseline directory gets a .r-e2e-visual.json sidecar with the viewport,
// timezone, and an optional dataset hash (`--data-cmd`). A changed dataset is
// refused unless --allow-data-drift is passed, because a comparison across two
// datasets says nothing about the layout.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { launchBrowser, resolveBase } from "./lib/browser.mjs";
import { decodePng, changedTiles, diffPng, encodePng } from "./lib/png.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    routes: ".e2e/routes.json",
    baseline: "",
    out: "tmp/e2e/visual.json",
    diffDir: "tmp/e2e/diffs",
    maxDiff: 0.5,
    threshold: 12,
    viewport: "",
    signIn: false,
    allowMissing: false,
    allowDataDrift: false,
    dataCmd: "",
    masks: [],
    autoMask: false,
    autoMaskDelay: 700,
    vars: {},
    settleMs: 900,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--routes") args.routes = next();
    else if (arg === "--baseline") args.baseline = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--diff-dir") args.diffDir = next();
    else if (arg === "--max-diff") args.maxDiff = Number(next());
    else if (arg === "--threshold") args.threshold = Number(next());
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--data-cmd") args.dataCmd = next();
    else if (arg === "--mask") args.masks.push(...String(next()).split(",").map((value) => value.trim()).filter(Boolean));
    else if (arg === "--auto-mask") args.autoMask = true;
    else if (arg === "--auto-mask-delay") args.autoMaskDelay = Number(next());
    else if (arg === "--settle") args.settleMs = Number(next());
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--allow-missing") args.allowMissing = true;
    else if (arg === "--allow-data-drift") args.allowDataDrift = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/visual-diff.mjs --base URL --routes file --baseline dir [--out file] [--diff-dir dir] [--max-diff 0.5] [--threshold 12] [--mask selector,...] [--auto-mask] [--data-cmd command] [--allow-data-drift] [--sign-in] [--allow-missing]",
      );
      process.exit(0);
    }
  }
  if (!args.baseline) throw new Error("--baseline is required");
  return args;
}

function substitute(value, vars) {
  return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

function datasetHash(command) {
  if (!command) return null;
  const result = spawnSync(command, { shell: true, encoding: "utf8", timeout: 120000 });
  if (result.error || result.status !== 0) {
    return `error:${createHash("sha256").update(String(result.stderr ?? result.error?.message ?? "")).digest("hex").slice(0, 16)}`;
  }
  return createHash("sha256").update(String(result.stdout ?? "").trim()).digest("hex").slice(0, 16);
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.routes, "utf8"));
const browserConfig = config.browser ?? {};
const rawBase = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!rawBase) throw new Error("set --base or baseUrl in the routes file");
const base = await resolveBase(rawBase);
const viewport = args.viewport || browserConfig.viewport || "1440x900";
const [width, height] = viewport.split("x").map(Number);
const vars = { ...(config.variables ?? {}), ...args.vars };
const masks = [...(config.visualMask ?? []), ...args.masks, "[data-e2e-volatile]"];
const baselineDir = resolve(args.baseline);
if (!existsSync(baselineDir)) throw new Error(`baseline directory not found: ${baselineDir}`);
mkdirSync(resolve(args.diffDir), { recursive: true });
mkdirSync(dirname(resolve(args.out)), { recursive: true });

const metaPath = join(baselineDir, ".r-e2e-visual.json");
const dataHash = datasetHash(args.dataCmd);
const currentMeta = {
  generatedAt: new Date().toISOString(),
  base,
  viewport,
  timezone: browserConfig.timezone || "",
  locale: browserConfig.locale || "",
  colorScheme: browserConfig.colorScheme || "",
  masks,
  dataHash,
};
let baselineMeta = null;
if (existsSync(metaPath)) {
  try {
    baselineMeta = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    baselineMeta = null;
  }
}
// The first run that supplies a dataset hash teaches the baseline what data it
// shows, so later runs can refuse a comparison across two datasets.
if (baselineMeta && !baselineMeta.dataHash && dataHash) {
  baselineMeta.dataHash = dataHash;
  writeFileSync(metaPath, JSON.stringify(baselineMeta, null, 2));
  console.log(`baseline dataset hash recorded: ${dataHash}`);
}
const identityProblems = [];
if (baselineMeta) {
  for (const key of ["viewport", "timezone", "locale", "colorScheme"]) {
    if (String(baselineMeta[key] ?? "") !== String(currentMeta[key] ?? "")) {
      identityProblems.push(`${key}: baseline ${JSON.stringify(baselineMeta[key] ?? "")} vs current ${JSON.stringify(currentMeta[key] ?? "")}`);
    }
  }
  if (baselineMeta.dataHash && dataHash && baselineMeta.dataHash !== dataHash) {
    identityProblems.push(`dataset hash: baseline ${baselineMeta.dataHash} vs current ${dataHash}`);
  }
} else {
  writeFileSync(metaPath, JSON.stringify(currentMeta, null, 2));
  console.log(`baseline identity recorded in ${metaPath}`);
}
for (const problem of identityProblems) {
  console.log(`${args.allowDataDrift ? "WARN " : "FAIL "} baseline mismatch: ${problem}`);
}
if (identityProblems.length > 0 && !args.allowDataDrift) {
  console.log("\nrefusing to compare across a different viewport or dataset; pass --allow-data-drift to override");
  process.exit(1);
}

const browser = await launchBrowser({ width, height });
const results = [];
try {
  await browser.emulate({
    width,
    height,
    touch: browserConfig.touch === true,
    mobile: browserConfig.touch === true,
    timezone: browserConfig.timezone || "",
    locale: browserConfig.locale || "",
    colorScheme: browserConfig.colorScheme || "",
    fixedTimeMs: Number(browserConfig.fixedTime ?? 0),
  });
  if (args.signIn) {
    await browser.signIn({
      baseUrl: base,
      path: config.login?.path ?? "/login",
      userSelector: config.login?.user ?? "input[name=username]",
      passSelector: config.login?.pass ?? "input[type=password]",
      submitSelector: config.login?.submit ?? "button[type=submit]",
      userValue: process.env.E2E_USER,
      passValue: process.env.E2E_PASS,
      settleMs: Number(config.login?.settleMs ?? 2500),
    });
  }

  for (const route of config.routes ?? []) {
    const path = substitute(route.path, vars);
    const baselinePath = join(baselineDir, `${route.name}.png`);
    if (!existsSync(baselinePath)) {
      results.push({ name: route.name, path, baseline: baselinePath, status: "missing", pass: args.allowMissing, percent: null });
      console.log(`${args.allowMissing ? "SKIP" : "FAIL"}  ${route.name}  no baseline`);
      continue;
    }
    try {
      await browser.goto(`${base}${path}`, { path: path.split("?")[0], settleMs: args.settleMs, pathTimeoutMs: 8000 });
    } catch (error) {
      results.push({ name: route.name, path, baseline: baselinePath, status: "navigation", pass: false, percent: null, error: error.message });
      console.log(`FAIL  ${route.name}  ${error.message}`);
      continue;
    }
    const routeMasks = [...masks, ...(route.visualMask ?? [])];
    const maskRects = await browser.rects(routeMasks).catch(() => []);
    const currentPath = join(resolve(args.diffDir), `${route.name}--current.png`);
    let currentBuffer = await browser.screenshotBuffer();
    writeFileSync(currentPath, currentBuffer);

    let autoMasked = 0;
    if (args.autoMask) {
      await new Promise((done) => setTimeout(done, args.autoMaskDelay));
      const second = await browser.screenshotBuffer();
      try {
        const first = decodePng(currentBuffer);
        const next = decodePng(second);
        if (first.width === next.width && first.height === next.height) {
          const tiles = changedTiles(first, next, { tolerance: args.threshold });
          // A page that changes everywhere is not a page with live regions; do
          // not mask the whole screen and call the comparison meaningful.
          if (tiles.length > 0 && tiles.length <= 400) {
            maskRects.push(...tiles);
            autoMasked = tiles.length;
          } else if (tiles.length > 400) {
            console.log(`WARN  ${route.name}  ${tiles.length} auto-mask tiles; too much of the page moves to compare it`);
          }
        }
      } catch {
        // Auto-mask is best effort; the manual masks still apply.
      }
    }

    let percent;
    let changed;
    let total;
    try {
      const before = decodePng(readFileSync(baselinePath));
      const after = decodePng(currentBuffer);
      if (before.width !== after.width || before.height !== after.height) {
        results.push({
          name: route.name,
          path,
          baseline: baselinePath,
          status: "size",
          pass: false,
          percent: 100,
          note: `${before.width}x${before.height} vs ${after.width}x${after.height}`,
        });
        console.log(`FAIL  ${route.name}  size changed ${before.width}x${before.height} -> ${after.width}x${after.height}`);
        continue;
      }
      const diff = diffPng(before, after, { tolerance: args.threshold, maskRects });
      percent = Number(diff.percent.toFixed(2));
      changed = diff.changed;
      total = diff.total;
      writeFileSync(join(resolve(args.diffDir), `${route.name}--diff.png`), encodePng(diff.diff));
    } catch (error) {
      results.push({ name: route.name, path, baseline: baselinePath, status: "error", pass: false, percent: null, error: error.message });
      console.log(`FAIL  ${route.name}  ${error.message}`);
      continue;
    }

    const pass = percent <= args.maxDiff;
    results.push({
      name: route.name,
      path,
      baseline: baselinePath,
      status: "checked",
      pass,
      percent,
      changedPixels: changed,
      comparedPixels: total,
      maskedRects: maskRects.length,
      autoMasked,
      screenshot: currentPath,
      diff: join(resolve(args.diffDir), `${route.name}--diff.png`),
    });
    console.log(`${pass ? "PASS" : "FAIL"}  ${route.name}  ${percent}% differ (${changed}/${total} px, ${maskRects.length} masked, ${autoMasked} auto, max ${args.maxDiff}%)`);
  }
} finally {
  await browser.close();
}

const failed = results.filter((row) => !row.pass);
const payload = {
  generatedAt: new Date().toISOString(),
  base,
  engine: "cdp",
  viewport,
  timezone: browserConfig.timezone || null,
  masks,
  dataHash,
  baseline: baselineDir,
  maxDiff: args.maxDiff,
  totals: { routes: results.length, passed: results.length - failed.length, failed: failed.length },
  results,
};
writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2));
console.log(`\n${payload.totals.passed}/${payload.totals.routes} visual checks passed`);
console.log(`evidence: ${args.out}`);
if (failed.length > 0) process.exit(1);
