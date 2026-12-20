#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = { ui: "", matrix: "", contract: "", spec: "", out: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--ui") args.ui = argv[++index];
    else if (arg === "--matrix") args.matrix = argv[++index];
    else if (arg === "--contract") args.contract = argv[++index];
    else if (arg === "--spec") args.spec = argv[++index];
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/check-ui-api.mjs --ui sweep.json --matrix matrix.json --contract ui-api-coverage.json [--spec openapi.json] [--out evidence.json]");
      process.exit(0);
    }
  }
  for (const key of ["ui", "matrix", "contract"]) {
    if (!args[key]) throw new Error(`--${key} is required`);
  }
  return args;
}

function routePattern(path) {
  const segments = String(path).split("/");
  const escaped = segments.map((part) => {
    if (/^\{[A-Za-z0-9_]+\}$/.test(part)) return "[^/]+";
    return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return new RegExp(`^${escaped.join("/")}/?$`);
}

function endpointKey(method, path) {
  return `${String(method).toUpperCase()} ${path}`;
}

function openApiOperations(spec) {
  const methods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
  const operations = [];
  for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
    if (!pathItem || typeof pathItem !== "object" || pathItem.$ref) {
      throw new Error(`cannot enumerate OpenAPI path item ${path}: expected an inline path item`);
    }
    for (const method of methods) {
      if (pathItem[method]) {
        if (Object.keys(pathItem[method].callbacks ?? {}).length > 0) {
          throw new Error(`OpenAPI callbacks under ${method.toUpperCase()} ${path} are not path operations; declare and verify them separately`);
        }
        operations.push({
          key: endpointKey(method, path),
          method: method.toUpperCase(),
          path,
          operationId: pathItem[method].operationId ?? "",
          parameters: [...(pathItem.parameters ?? []), ...(pathItem[method].parameters ?? [])],
          requestBody: pathItem[method].requestBody ?? null,
        });
      }
    }
  }
  if (Object.keys(spec.webhooks ?? {}).length > 0) {
    throw new Error("OpenAPI webhooks are not path operations; declare and verify them with a separate webhook contract");
  }
  return operations;
}

function parameterKey(parameter) {
  return `${String(parameter.in ?? "").toLowerCase()}:${parameter.name}`;
}

function requiredParameterKeys(operation) {
  const keys = new Set();
  for (const parameter of operation.parameters) {
    if (!parameter || parameter.$ref || !parameter.name || !["path", "query", "header", "cookie"].includes(parameter.in)) {
      throw new Error(`cannot enumerate parameter in ${operation.key}; use an inline OpenAPI parameter`);
    }
    keys.add(parameterKey(parameter));
  }
  const body = operation.requestBody;
  if (body) {
    if (body.$ref) throw new Error(`cannot enumerate requestBody in ${operation.key}; use an inline requestBody`);
    for (const media of Object.values(body.content ?? {})) {
      const schema = media?.schema;
      if (!schema) continue;
      if (schema.$ref) throw new Error(`cannot enumerate requestBody schema in ${operation.key}; use an inline schema`);
      for (const name of Object.keys(schema.properties ?? {})) keys.add(`body:${name}`);
    }
  }
  return keys;
}

const args = parseArgs(process.argv.slice(2));
const ui = JSON.parse(readFileSync(args.ui, "utf8"));
const matrix = JSON.parse(readFileSync(args.matrix, "utf8"));
const contract = JSON.parse(readFileSync(args.contract, "utf8"));
const spec = args.spec ? JSON.parse(readFileSync(args.spec, "utf8")) : null;
if (!Array.isArray(ui.routes) || !Array.isArray(matrix.checks) || !Array.isArray(contract.endpoints) || contract.endpoints.length === 0) {
  throw new Error("expected ui.routes, matrix.checks, and a non-empty contract.endpoints array");
}

const observed = [];
const seenKeys = new Set();
for (const route of ui.routes) {
  for (const request of route.network?.apiRequests ?? []) {
    const key = endpointKey(request.method, request.path);
    const record = {
      route: route.name,
      method: String(request.method).toUpperCase(),
      path: request.path,
      status: Number(request.status ?? 0),
      ...(Array.isArray(request.queryKeys) ? { queryKeys: request.queryKeys } : {}),
      ...(Array.isArray(request.bodyKeys) ? { bodyKeys: request.bodyKeys } : {}),
      ...(Array.isArray(request.headerNames) ? { headerNames: request.headerNames } : {}),
      ...(Array.isArray(request.cookieNames) ? { cookieNames: request.cookieNames } : {}),
      ...(request.correlationId ? { correlationId: request.correlationId } : {}),
      ...(request.pending === true ? { pending: true } : {}),
    };
    const signature = `${route.name}\0${key}\0${record.status}\0${(record.queryKeys ?? []).join(",")}\0${(record.bodyKeys ?? []).join(",")}\0${(record.headerNames ?? []).join(",")}\0${(record.cookieNames ?? []).join(",")}\0${record.correlationId ?? ""}`;
    if (!seenKeys.has(signature)) {
      seenKeys.add(signature);
      observed.push(record);
    }
  }
}

const endpoints = contract.endpoints.map((endpoint) => {
  if (!endpoint.name || !endpoint.method || !endpoint.path || !Array.isArray(endpoint.expectedStatuses) || endpoint.expectedStatuses.length === 0 || !Array.isArray(endpoint.uiRoutes) || !Array.isArray(endpoint.matrixChecks) || endpoint.matrixChecks.length === 0) {
    throw new Error("each endpoint needs name, method, path, non-empty expectedStatuses, uiRoutes, and non-empty matrixChecks");
  }
  return { ...endpoint, method: String(endpoint.method).toUpperCase(), pattern: routePattern(endpoint.path) };
});

const violations = [];
const results = [];
const openApi = spec ? openApiOperations(spec) : [];
if (spec && openApi.length === 0) throw new Error("OpenAPI document declares no HTTP operations under paths");
if (spec) {
  const declaredByKey = new Map();
  for (const endpoint of endpoints) {
    const key = endpointKey(endpoint.method, endpoint.path);
    if (declaredByKey.has(key)) violations.push({ endpoint: key, detail: "declared more than once in the UI/API contract" });
    else declaredByKey.set(key, endpoint);
  }
  const openApiByKey = new Map(openApi.map((operation) => [operation.key, operation]));
  for (const operation of openApi) {
    if (!declaredByKey.has(operation.key)) {
      const detail = `OpenAPI operation${operation.operationId ? ` "${operation.operationId}"` : ""} is not declared in the UI/API contract`;
      violations.push({ endpoint: operation.key, detail });
      console.log(`FAIL  ${operation.key}  ${detail}`);
    }
  }
  for (const endpoint of endpoints) {
    const key = endpointKey(endpoint.method, endpoint.path);
    if (!openApiByKey.has(key)) {
      const detail = "declared endpoint is not an OpenAPI operation";
      violations.push({ endpoint: key, detail });
      console.log(`FAIL  ${key}  ${detail}`);
    }
    const operation = openApiByKey.get(key);
    if (operation) {
      const declaredParameters = new Map();
      for (const check of endpoint.parameterChecks ?? []) {
        if (!check?.in || !check?.name || !Array.isArray(check.cases) || check.cases.length === 0) {
          violations.push({ endpoint: key, detail: "each parameterChecks entry needs in, name, and non-empty cases with kind and matrixChecks" });
          continue;
        }
        const pKey = `${String(check.in).toLowerCase()}:${check.name}`;
        if (declaredParameters.has(pKey)) violations.push({ endpoint: key, detail: `parameter ${pKey} is declared more than once` });
        declaredParameters.set(pKey, check);
        const kinds = new Set(check.cases.map((item) => item?.kind));
        for (const kind of ["valid", "invalid", "boundary"]) {
          if (!kinds.has(kind)) violations.push({ endpoint: key, detail: `parameter "${pKey}" is missing a "${kind}" test case` });
        }
      }
      const requiredParameters = requiredParameterKeys(operation);
      for (const pKey of requiredParameters) {
        if (!declaredParameters.has(pKey)) {
          const detail = `OpenAPI parameter "${pKey}" has no parameterChecks entry`;
          violations.push({ endpoint: key, detail });
          console.log(`FAIL  ${key}  ${detail}`);
        }
      }
      for (const [pKey, check] of declaredParameters) {
        if (!requiredParameters.has(pKey)) {
          const detail = `parameterChecks entry "${pKey}" is not declared by OpenAPI`;
          violations.push({ endpoint: key, detail });
        }
        for (const item of check.cases) {
          if (!["valid", "invalid", "boundary"].includes(item?.kind) || !Array.isArray(item.matrixChecks) || item.matrixChecks.length === 0) {
            violations.push({ endpoint: key, detail: `parameter "${pKey}" has a malformed test case; each case needs a supported kind and matrixChecks` });
            continue;
          }
          for (const label of item.matrixChecks) {
            const checks = matrix.checks.filter((entry) => entry.label === label);
            if (checks.length === 0 || checks.some((entry) => entry.pass !== true)) {
              const detail = `parameter "${pKey}" ${item.kind} matrix assertion "${label}" is missing or failed`;
              violations.push({ endpoint: key, detail });
              console.log(`FAIL  ${key}  ${detail}`);
            }
          }
        }
      }
    }
  }
}
for (const endpoint of endpoints) {
  const matches = observed.filter((request) => request.method === endpoint.method && endpoint.pattern.test(request.path));
  const endpointViolations = [];
  for (const uiRoute of endpoint.uiRoutes) {
    const routeMatches = matches.filter((request) => request.route === uiRoute);
    if (routeMatches.length === 0) endpointViolations.push(`not observed from UI route "${uiRoute}"`);
    else {
      const completed = routeMatches.filter((request) => request.pending !== true);
      if (completed.length === 0) endpointViolations.push(`UI route "${uiRoute}" only produced pending requests; no final response was observed`);
      else if (!completed.every((request) => endpoint.expectedStatuses.includes(request.status))) {
        endpointViolations.push(`UI route "${uiRoute}" returned status(es) ${[...new Set(completed.map((request) => request.status))].join(", ")}, expected ${endpoint.expectedStatuses.join(" or ")}`);
      }
    }
  }
  for (const label of endpoint.matrixChecks) {
    const checks = matrix.checks.filter((item) => item.label === label);
    if (checks.length === 0) endpointViolations.push(`matrix assertion "${label}" is missing`);
    else if (checks.some((check) => check.pass !== true)) endpointViolations.push(`matrix assertion "${label}" did not pass for every matching check`);
  }
  if (spec) {
    for (const check of endpoint.parameterChecks ?? []) {
      const location = String(check.in).toLowerCase();
      if (location === "path" && !String(endpoint.path).includes(`{${check.name}}`)) {
        endpointViolations.push(`path parameter "${check.name}" does not appear in the endpoint path template`);
        continue;
      }
      if (endpoint.uiRoutes.length === 0 || !["query", "body", "header", "cookie"].includes(location)) continue;
      const fieldKey = { query: "queryKeys", body: "bodyKeys", header: "headerNames", cookie: "cookieNames" }[location];
      const present = matches.some((request) =>
        endpoint.uiRoutes.includes(request.route) &&
        (request[fieldKey] ?? []).some((name) => String(name).toLowerCase() === String(check.name).toLowerCase()),
      );
      if (!present) {
        endpointViolations.push(`OpenAPI ${location}:${check.name} was never observed by name in an allowed UI request; values are intentionally not stored`);
      }
    }
  }
  for (const detail of endpointViolations) {
    violations.push({ endpoint: endpoint.name, detail });
    console.log(`FAIL  ${endpoint.name}  ${detail}`);
  }
  if (endpointViolations.length === 0) console.log(`PASS  ${endpoint.name}  ${endpoint.method} ${endpoint.path}`);
  results.push({ name: endpoint.name, method: endpoint.method, path: endpoint.path, uiRoutes: endpoint.uiRoutes, observed: matches, violations: endpointViolations });
}

for (const request of observed) {
  const known = endpoints.some((endpoint) => endpoint.method === request.method && endpoint.pattern.test(request.path));
  if (!known) {
    const detail = `observed from UI route "${request.route}" but not declared`;
    violations.push({ endpoint: endpointKey(request.method, request.path), detail });
    console.log(`FAIL  ${request.method} ${request.path}  ${detail}`);
  }
}

const evidence = {
  generatedAt: new Date().toISOString(),
  ui: args.ui,
  matrix: args.matrix,
  contract: args.contract,
  ...(args.spec ? { spec: args.spec } : {}),
  totals: { declared: results.length, observed: observed.length, openApiOperations: openApi.length, violations: violations.length },
  endpoints: results,
  violations,
};
if (args.out) {
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(evidence, null, 2));
  console.log(`evidence: ${args.out}`);
}
console.log(`\n${violations.length} UI/API coverage violation(s) across ${results.length} required endpoint(s)`);
if (violations.length > 0) process.exit(1);
