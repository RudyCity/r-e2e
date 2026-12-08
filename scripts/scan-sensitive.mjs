#!/usr/bin/env node
// Scan a working tree for secrets, personal data, and absolute paths before a
// public commit or a report export.
//
//   node scripts/scan-sensitive.mjs .
//   node scripts/scan-sensitive.mjs . --patterns .e2e/redaction.txt
//   node scripts/scan-sensitive.mjs . --allow .e2e/scan-allow.json
//   node scripts/scan-sensitive.mjs . --json tmp/scan.json
//
// The scanner prints a masked match, never the whole value. A secret finding
// exits 1. Email and absolute-path findings are warnings and exit 0 unless
// --strict is passed.
//
// Some literals are legitimate and must stay visible (a seeder sets the initial
// password; a test fixture needs a known token). Exempt them with a reason:
//
//   { "allow": [
//     { "file": "scripts/seed.ts", "pattern": "literal secret assignment",
//       "reason": "the seeder creates the documented demo accounts" }
//   ] }
//
// An allowed finding is printed as ALLOW, reported in the JSON, and does not
// fail the run. A rule without a reason is ignored, so the exemption list
// cannot grow silently.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

const LIMIT_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "vendor", "coverage", ".turbo"]);
const SKIP_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tar", ".7z",
  ".db", ".sqlite", ".sqlite3", ".woff", ".woff2", ".ttf", ".otf", ".mp4", ".mov", ".mp3",
  ".xlsx", ".xls", ".docx", ".pptx", ".jar", ".exe", ".dll", ".so", ".dylib", ".bin",
]);
const SKIP_FILES = new Set(["scan-sensitive.mjs", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"]);

const patterns = [
  { name: "private key", severity: "error", regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { name: "github token", severity: "error", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github fine-grained token", severity: "error", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "aws access key", severity: "error", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "slack token", severity: "error", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "stripe live key", severity: "error", regex: /\bsk_live_[A-Za-z0-9]{10,}\b/g },
  { name: "google api key", severity: "error", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: "json web token", severity: "error", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: "credentials in url", severity: "error", regex: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s]+/gi },
  { name: "literal secret assignment", severity: "error", regex: /(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)\s*[:=]\s*["'][^"'\s]{6,}["']/gi },
  { name: "windows user path", severity: "warn", regex: /[A-Za-z]:\\Users\\[^\\\s]+/g },
  { name: "unix home path", severity: "warn", regex: /(?:\/home\/|\/Users\/)[A-Za-z0-9._-]+\//g },
  { name: "email address", severity: "warn", regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
];

function parseArgs(argv) {
  const args = { root: ".", patterns: "", json: "", strict: false, includeTmp: false, allow: "", showAllowed: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--patterns") args.patterns = argv[++index];
    else if (arg === "--allow") args.allow = argv[++index];
    else if (arg === "--json") args.json = argv[++index];
    else if (arg === "--strict") args.strict = true;
    else if (arg === "--show-allowed") args.showAllowed = true;
    else if (arg === "--include-tmp") args.includeTmp = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/scan-sensitive.mjs [dir] [--patterns file] [--allow .e2e/scan-allow.json] [--json file] [--strict] [--show-allowed] [--include-tmp]");
      process.exit(0);
    } else if (!arg.startsWith("-")) args.root = arg;
  }
  if (!args.allow && existsSync(join(args.root, ".e2e", "scan-allow.json"))) args.allow = join(args.root, ".e2e", "scan-allow.json");
  return args;
}

function loadAllowlist(path) {
  if (!path || !existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return (parsed.allow ?? []).filter((rule) => rule && typeof rule.file === "string" && typeof rule.reason === "string" && rule.reason.trim().length > 0);
  } catch (error) {
    console.error(`allowlist unreadable (${path}): ${error.message}`);
    return [];
  }
}

function fileMatches(ruleFile, file) {
  const normalized = file.replaceAll("\\", "/");
  const wanted = String(ruleFile).replaceAll("\\", "/");
  if (wanted.includes("*")) {
    const source = wanted.split("*").map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`(^|/)${source}$`).test(normalized);
  }
  return normalized === wanted || normalized.endsWith(`/${wanted}`) || normalized.endsWith(wanted);
}

function allowanceFor(rules, finding) {
  return rules.find(
    (rule) =>
      fileMatches(rule.file, finding.file) &&
      (!rule.pattern || rule.pattern === finding.name) &&
      (rule.line === undefined || Number(rule.line) === finding.line),
  );
}

function mask(value) {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= 6) return "***";
  return `${text.slice(0, 3)}***${text.slice(-2)}`;
}

function walk(dir, files, includeTmp) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (!includeTmp && entry.name === "tmp") continue;
      walk(full, files, includeTmp);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SKIP_FILES.has(entry.name)) continue;
    if (SKIP_EXT.has(extname(entry.name).toLowerCase())) continue;
    const info = statSync(full);
    if (info.size > LIMIT_BYTES) continue;
    files.push(full);
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.patterns) {
  for (const line of readFileSync(args.patterns, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const at = trimmed.indexOf("=");
    const name = at > 0 ? trimmed.slice(0, at) : "custom pattern";
    const source = at > 0 ? trimmed.slice(at + 1) : trimmed;
    try {
      patterns.push({ name, severity: "error", regex: new RegExp(source, "g") });
    } catch (error) {
      console.error(`bad pattern on line: ${trimmed}`);
    }
  }
}

const files = [];
walk(args.root, files, args.includeTmp);

const findings = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  if (text.includes("\u0000")) continue;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.length > 4000) continue;
    for (const pattern of patterns) {
      for (const match of line.matchAll(pattern.regex)) {
        findings.push({
          file,
          line: index + 1,
          name: pattern.name,
          severity: pattern.severity,
          match: mask(match[0]),
        });
      }
    }
  }
}

const allowRules = loadAllowlist(args.allow);
const allowed = [];
const active = [];
for (const finding of findings) {
  const rule = allowanceFor(allowRules, finding);
  if (rule) allowed.push({ ...finding, reason: rule.reason });
  else active.push(finding);
}

const errors = active.filter((row) => row.severity === "error");
const warnings = active.filter((row) => row.severity === "warn");
const allowedErrors = allowed.filter((row) => row.severity === "error");

for (const row of active) {
  console.log(`${row.severity === "error" ? "ERROR" : "WARN "}  ${row.file}:${row.line}  ${row.name}: ${row.match}`);
}
if (args.showAllowed) {
  for (const row of allowed) {
    console.log(`ALLOW  ${row.file}:${row.line}  ${row.name}: ${row.match}  (${row.reason})`);
  }
}

console.log(`\nscanned ${files.length} files, ${errors.length} errors, ${warnings.length} warnings, ${allowed.length} allowed`);
if (args.allow) console.log(`allowlist: ${args.allow} (${allowRules.length} rules)`);
if (args.json) {
  writeFileSync(
    args.json,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        root: args.root,
        files: files.length,
        errors,
        warnings,
        allowed,
        allowlist: args.allow || null,
      },
      null,
      2,
    ),
  );
  console.log(`json: ${args.json}`);
}
if (allowedErrors.length > 0) console.log(`${allowedErrors.length} error-level finding(s) exempted by the allowlist`);
if (errors.length > 0 || (args.strict && warnings.length > 0)) process.exit(1);

