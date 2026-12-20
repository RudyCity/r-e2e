#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { inventory: "", ui: "", matrix: "", api: "", permissions: "", out: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--inventory") args.inventory = argv[++index];
    else if (arg === "--ui") args.ui = argv[++index];
    else if (arg === "--matrix") args.matrix = argv[++index];
    else if (arg === "--api") args.api = argv[++index];
    else if (arg === "--permissions") args.permissions = argv[++index];
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/check-capabilities.mjs --inventory product-capabilities.json --ui sweep.json --matrix matrix.json --api ui-api-coverage.json [--permissions permissions.json] --out capability-gaps.json");
      process.exit(0);
    }
  }
  for (const key of ["inventory", "ui", "matrix", "api", "out"]) {
    if (!args[key]) throw new Error(`--${key} is required`);
  }
  return args;
}

function routePattern(path) {
  const escaped = String(path).split("/").map((part) =>
    /^\{[A-Za-z0-9_]+\}$/.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return new RegExp(`^${escaped.join("/")}/?$`);
}

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

const args = parseArgs(process.argv.slice(2));
const inventory = read(args.inventory);
const ui = read(args.ui);
const matrix = read(args.matrix);
const api = read(args.api);
const permissions = args.permissions ? read(args.permissions) : null;
if (!Array.isArray(inventory.capabilities) || inventory.capabilities.length === 0) {
  throw new Error("inventory.capabilities must be a non-empty array");
}
if (!Array.isArray(ui.routes) || !Array.isArray(matrix.checks) || !Array.isArray(api.endpoints)) {
  throw new Error("expected ui.routes, matrix.checks, and api.endpoints evidence");
}
const modules = inventory.modules ?? [];
if (!Array.isArray(modules)) throw new Error("inventory.modules must be an array when provided");
const moduleById = new Map();
for (const module of modules) {
  if (!module?.id || !module.name || !Array.isArray(module.uiRoutes) || !Array.isArray(module.capabilities)) {
    throw new Error("each module needs id, name, uiRoutes, and capabilities arrays");
  }
  if (moduleById.has(module.id)) throw new Error(`duplicate module id: ${module.id}`);
  moduleById.set(module.id, module);
}

const findings = [];
const actionResults = [];
function finding(action, classification, detail) {
  findings.push({ module: action.module ?? null, capability: action.capability, action: action.name, role: action.role, classification, source: action.source, detail });
}

for (const capability of inventory.capabilities) {
  if (!capability.id || !capability.intent || !capability.source?.type || !capability.source?.reference || !Array.isArray(capability.actions)) {
    throw new Error("each capability needs id, intent, source.type, source.reference, and actions");
  }
  const source = String(capability.source.reference).trim();
  const sourceIsPlaceholder = !source || /replace with|todo|tbd|fill in/i.test(source);
  const module = capability.module ? moduleById.get(capability.module) : null;
  if (modules.length > 0 && !module) throw new Error(`capability "${capability.id}" references missing module "${capability.module ?? ""}"`);
  if (module && !module.capabilities.includes(capability.id)) {
    throw new Error(`module "${module.id}" does not list capability "${capability.id}"`);
  }
  for (const item of capability.actions) {
    if (!item?.name || !item.endpoint || !Array.isArray(item.uiRoutes) || item.uiRoutes.length === 0 || !Array.isArray(item.matrixChecks) || item.matrixChecks.length === 0) {
      throw new Error(`capability "${capability.id}" action needs name, endpoint, non-empty uiRoutes, and matrixChecks`);
    }
    const action = {
      capability: capability.id,
      module: capability.module ?? null,
      name: item.name,
      role: item.role ?? capability.role ?? "",
      source: capability.source,
    };
    const problems = [];
    const match = String(item.endpoint).match(/^([A-Z]+)\s+(.+)$/i);
    if (!match) throw new Error(`invalid endpoint "${item.endpoint}" in ${capability.id}/${item.name}; expected "METHOD /path"`);
    const method = match[1].toUpperCase();
    const path = match[2];
    const declared = api.endpoints.find((endpoint) =>
      String(endpoint.method).toUpperCase() === method && routePattern(endpoint.path).test(path),
    );
    if (!declared) problems.push(`required API operation ${method} ${path} is not declared`);
    else {
      if ((declared.violations ?? []).length > 0) {
        problems.push(`API evidence for ${method} ${path} has ${declared.violations.length} violation(s)`);
      }
      for (const routeName of item.uiRoutes) {
        if (!(declared.uiRoutes ?? []).includes(routeName)) {
          problems.push(`API contract does not bind ${method} ${path} to UI route "${routeName}"`);
        }
        if (!(declared.observed ?? []).some((request) => request.route === routeName && String(request.method).toUpperCase() === method && routePattern(path).test(request.path))) {
          problems.push(`API evidence did not observe ${method} ${path} from UI route "${routeName}"`);
        }
      }
    }
    for (const routeName of item.uiRoutes) {
      if (module && !module.uiRoutes.includes(routeName)) {
        problems.push(`UI route "${routeName}" is not listed in module "${module.id}"`);
      }
      const route = ui.routes.find((entry) => entry.name === routeName);
      if (!route) {
        problems.push(`required UI route "${routeName}" is missing from the sweep`);
        continue;
      }
      const requestSeen = (route.network?.apiRequests ?? []).some((request) =>
        String(request.method).toUpperCase() === method && routePattern(path).test(request.path),
      );
      if (!requestSeen) problems.push(`${method} ${path} was not observed from UI route "${routeName}"`);
    }
    for (const label of item.matrixChecks) {
      const checks = matrix.checks.filter((check) => check.label === label);
      if (checks.length === 0) problems.push(`matrix assertion "${label}" is missing`);
      else if (checks.some((check) => check.pass !== true)) problems.push(`matrix assertion "${label}" failed`);
    }
    if (permissions && action.role) {
      const role = (permissions.roles ?? []).find((entry) => entry.role === action.role);
      if (!role) problems.push(`permission evidence for role "${action.role}" is missing`);
      else {
        for (const routeName of item.uiRoutes) {
          const routeAccess = (role.routes ?? []).find((entry) => entry.name === routeName);
          if (!routeAccess || routeAccess.pass !== true || routeAccess.expected !== "allow" || routeAccess.actual !== "allow") {
            problems.push(`role "${action.role}" is not proven allowed on UI route "${routeName}"`);
          }
        }
      }
    }
    for (const detail of problems) {
      finding(action, sourceIsPlaceholder ? "suspected gap" : "confirmed gap", detail);
    }
    if (problems.length === 0 && sourceIsPlaceholder) {
      finding(action, "decision needed", "capability source reference is a placeholder; passing evidence does not establish product intent");
    }
    actionResults.push({ ...action, endpoint: `${method} ${path}`, uiRoutes: item.uiRoutes, matrixChecks: item.matrixChecks, pass: problems.length === 0, problems });
  }
}

const moduleResults = modules.map((module) => {
  const missingRoutes = module.uiRoutes.filter((routeName) => !ui.routes.some((entry) => entry.name === routeName));
  const unknownCapabilities = module.capabilities.filter((id) => !inventory.capabilities.some((entry) => entry.id === id));
  const misplacedCapabilities = module.capabilities.filter((id) => {
    const capability = inventory.capabilities.find((entry) => entry.id === id);
    return capability && capability.module !== module.id;
  });
  for (const routeName of missingRoutes) {
    findings.push({
      module: module.id,
      action: "module route",
      classification: "suspected gap",
      source: module.source ?? null,
      detail: `declared UI route "${routeName}" is missing from the sweep`,
    });
  }
  for (const id of unknownCapabilities) {
    findings.push({
      module: module.id,
      action: "module inventory",
      classification: "suspected gap",
      source: module.source ?? null,
      detail: `module references unknown capability "${id}"`,
    });
  }
  for (const id of misplacedCapabilities) {
    findings.push({
      module: module.id,
      capability: id,
      action: "module inventory",
      classification: "suspected gap",
      source: module.source ?? null,
      detail: `capability "${id}" points to a different module`,
    });
  }
  const actions = actionResults.filter((action) => action.module === module.id);
  return {
    id: module.id,
    name: module.name,
    expectedUiRoutes: module.uiRoutes,
    missingUiRoutes: missingRoutes,
    capabilities: module.capabilities,
    actions: actions.length,
    passedActions: actions.filter((action) => action.pass).length,
    gaps: findings.filter((entry) => entry.module === module.id || actions.some((action) => action.capability === entry.capability && action.module === module.id)).length,
  };
});

const evidence = {
  generatedAt: new Date().toISOString(),
  inventory: args.inventory,
  totals: {
    capabilities: inventory.capabilities.length,
    modules: modules.length,
    actions: actionResults.length,
    passed: actionResults.filter((action) => action.pass).length,
    findings: findings.length,
    confirmedGaps: findings.filter((entry) => entry.classification === "confirmed gap").length,
    suspectedGaps: findings.filter((entry) => entry.classification === "suspected gap").length,
    decisionsNeeded: findings.filter((entry) => entry.classification === "decision needed").length,
  },
  modules: moduleResults,
  actions: actionResults,
  findings,
};
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(evidence, null, 2));
for (const entry of findings) {
  console.log(`${entry.classification.toUpperCase()}  ${entry.capability}/${entry.action} [${entry.role || "role unspecified"}]  ${entry.detail}`);
}
console.log(`\n${evidence.totals.passed}/${evidence.totals.actions} capability actions proven; ${findings.length} finding(s)`);
console.log(`evidence: ${args.out}`);
if (findings.some((entry) => entry.classification === "confirmed gap")) process.exitCode = 1;
