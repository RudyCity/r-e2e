#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { inventory: "", api: "", routes: "", out: "tmp/e2e/capability-candidates.json" };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--inventory") args.inventory = argv[++index];
    else if (argv[index] === "--api") args.api = argv[++index];
    else if (argv[index] === "--routes") args.routes = argv[++index];
    else if (argv[index] === "--out") args.out = argv[++index];
    else if (argv[index] === "--help" || argv[index] === "-h") {
      console.log("usage: node scripts/discover-capability-candidates.mjs --inventory product-capabilities.json --api ui-api-evidence.json [--routes routes.json] [--out candidates.json]");
      process.exit(0);
    }
  }
  if (!args.inventory || !args.api) throw new Error("--inventory and --api are required");
  return args;
}

const args = parseArgs(process.argv.slice(2));
const inventory = JSON.parse(readFileSync(args.inventory, "utf8"));
const api = JSON.parse(readFileSync(args.api, "utf8"));
const routeConfig = args.routes ? JSON.parse(readFileSync(args.routes, "utf8")) : null;
if (!Array.isArray(inventory.capabilities) || !Array.isArray(api.endpoints)) {
  throw new Error("expected inventory.capabilities and api.endpoints arrays");
}

const normalize = (method, path) => `${String(method).toUpperCase()} ${path}`;
const implemented = new Set(api.endpoints.map((endpoint) => normalize(endpoint.method, endpoint.path)));
const owned = new Set();
const ownedRoutes = new Set();
for (const module of inventory.modules ?? []) {
  for (const route of module.uiRoutes ?? []) ownedRoutes.add(route);
}
for (const capability of inventory.capabilities) {
  for (const action of capability.actions ?? []) {
    for (const route of action.uiRoutes ?? []) ownedRoutes.add(route);
    const match = String(action.endpoint ?? "").match(/^([A-Z]+)\s+(.+)$/i);
    if (match) owned.add(normalize(match[1], match[2]));
  }
}

const candidates = [];
for (const route of routeConfig?.routes ?? []) {
  const routeName = route.name ?? route.path;
  if (!routeName || ownedRoutes.has(routeName)) continue;
  candidates.push({
    kind: "unmapped-ui-route",
    candidate: routeName,
    path: route.path ?? "",
    confidence: "evidence-only",
    basis: "A configured UI route is not associated with an inventoried product capability/module.",
    decision: "Review whether this route represents a user-facing feature, shell/auth utility, or intentionally standalone screen.",
  });
}
for (const endpoint of api.endpoints) {
  const endpointKey = normalize(endpoint.method, endpoint.path);
  if (!owned.has(endpointKey)) {
    candidates.push({
      kind: "unmapped-operation",
      candidate: endpointKey,
      confidence: "evidence-only",
      basis: "API operation exists in coverage evidence but no product capability action references it.",
      decision: "Review whether this is a user-facing capability, infrastructure endpoint, or intentionally internal operation.",
    });
  }
}

const collectionReads = api.endpoints.filter((endpoint) =>
  String(endpoint.method).toUpperCase() === "GET" && !/\{[^/]+\}/.test(endpoint.path),
);
for (const endpoint of collectionReads) {
  const path = endpoint.path.replace(/\/$/, "");
  const siblings = [
    { method: "POST", action: "create" },
  ];
  for (const sibling of siblings) {
    const key = normalize(sibling.method, path);
    if (implemented.has(key) || owned.has(key)) continue;
    candidates.push({
      kind: "possible-crud-sibling",
      resource: path,
      candidate: key,
      confidence: "low",
      basis: `A collection read (${normalize("GET", endpoint.path)}) exists, but the conventional ${sibling.action} sibling is not in the API inventory.`,
      decision: `Check the product requirement before adding ${sibling.action}; read-only collections may be intentional.`,
    });
  }
}
const itemReads = api.endpoints.filter((endpoint) =>
  String(endpoint.method).toUpperCase() === "GET" && /\{[^/]+\}\/?$/.test(endpoint.path),
);
for (const endpoint of itemReads) {
  const path = endpoint.path.replace(/\/$/, "");
  for (const sibling of [{ method: "PATCH", action: "update" }, { method: "DELETE", action: "delete" }]) {
    const key = normalize(sibling.method, path);
    if (implemented.has(key) || owned.has(key)) continue;
    candidates.push({
      kind: "possible-crud-sibling",
      resource: path.replace(/\/\{[^/]+\}$/, ""),
      candidate: key,
      confidence: "low",
      basis: `A resource detail read (${normalize("GET", endpoint.path)}) exists, but the conventional ${sibling.action} sibling is not in the API inventory.`,
      decision: `Check the product requirement before adding ${sibling.action}; this may intentionally be read-only.`,
    });
  }
}

const result = {
  generatedAt: new Date().toISOString(),
  inputs: { inventory: args.inventory, api: args.api, routes: args.routes || null },
  totals: {
    candidates: candidates.length,
    unmappedOperations: candidates.filter((item) => item.kind === "unmapped-operation").length,
    unmappedUiRoutes: candidates.filter((item) => item.kind === "unmapped-ui-route").length,
    possibleCrudSiblings: candidates.filter((item) => item.kind === "possible-crud-sibling").length,
  },
  candidates,
  caveat: "Candidates are heuristics for product review, never confirmed defects. They do not read product intent absent from the supplied inventory and API evidence.",
};
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(result, null, 2));
for (const candidate of candidates) console.log(`REVIEW  ${candidate.candidate}  ${candidate.basis}`);
console.log(`\n${candidates.length} review candidate(s); no candidate is automatically a defect`);
console.log(`evidence: ${args.out}`);
