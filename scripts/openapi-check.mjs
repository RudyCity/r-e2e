#!/usr/bin/env node
// Validate recorded response shapes against an OpenAPI document.
//
//   node scripts/openapi-check.mjs \
//     --spec openapi.json \
//     --manifest .e2e/shapes.json \
//     --shapes tmp/e2e/shapes.json \
//     --out tmp/e2e/openapi.json
//
// The shape snapshot comes from snapshot-shape.mjs. If a manifest request has an
// "openapi" block, it wins:
//   { "name": "items", "path": "/api/items",
//     "openapi": { "path": "/api/items", "method": "get", "status": "200" } }
// Otherwise the request path and method are looked up directly.
//
// This is a shape check, not a value check. Formats, ranges, enums, and string
// patterns are not evaluated.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { operationSchema, validateShape } from "./lib/openapi.mjs";

function parseArgs(argv) {
  const args = { spec: "", manifest: ".e2e/shapes.json", shapes: "tmp/e2e/shapes.json", out: "tmp/e2e/openapi.json" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--spec") args.spec = argv[++index];
    else if (arg === "--manifest") args.manifest = argv[++index];
    else if (arg === "--shapes") args.shapes = argv[++index];
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/openapi-check.mjs --spec file [--manifest file] [--shapes file] [--out file]");
      process.exit(0);
    }
  }
  if (!args.spec) throw new Error("--spec is required");
  return args;
}

const args = parseArgs(process.argv.slice(2));
const spec = JSON.parse(readFileSync(args.spec, "utf8"));
const manifest = JSON.parse(readFileSync(args.manifest, "utf8"));
const snapshot = JSON.parse(readFileSync(args.shapes, "utf8"));
const results = [];

for (const request of manifest.requests ?? []) {
  const shape = snapshot.shapes?.[request.name];
  if (!shape) {
    results.push({ name: request.name, status: "missing-shape", errors: [], pass: false });
    continue;
  }
  const openapi = request.openapi ?? {
    path: String(request.path ?? "").split("?")[0],
    method: request.method ?? "get",
    status: "200",
  };
  const found = operationSchema(spec, openapi.path, openapi.method, openapi.status ?? "200");
  if (found.error) {
    results.push({ name: request.name, status: "no-schema", path: openapi.path, errors: [], note: found.error, pass: true });
    continue;
  }
  const errors = validateShape(spec, found.schema, shape, request.name);
  results.push({
    name: request.name,
    status: errors.length === 0 ? "valid" : "invalid",
    path: openapi.path,
    method: openapi.method,
    errors,
    pass: errors.length === 0,
  });
  console.log(`${errors.length === 0 ? "PASS" : "FAIL"}  ${request.name}  ${openapi.method.toUpperCase()} ${openapi.path}`);
  for (const error of errors) console.log(`      ${error.path}: ${error.kind} ${error.message}`);
}

const failed = results.filter((row) => !row.pass);
const checked = results.filter((row) => row.status === "valid" || row.status === "invalid");
const payload = {
  generatedAt: new Date().toISOString(),
  spec: args.spec,
  totals: { requests: results.length, checked: checked.length, passed: checked.length - checked.filter((row) => !row.pass).length, failed: failed.length },
  results,
};
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(payload, null, 2));
console.log(`\n${payload.totals.passed}/${payload.totals.checked} checked responses match the schema`);
console.log(`evidence: ${args.out}`);
if (failed.length > 0) process.exit(1);
