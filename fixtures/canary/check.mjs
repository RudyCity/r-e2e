#!/usr/bin/env node
// Canary suite: each gate must FAIL on a known defect and PASS on the clean
// fixture. A green gate on a broken fixture is itself the bug this file catches.
//
//   node fixtures/canary/check.mjs
//
// Browser gates run only when Chrome is available; without it they are reported
// as SKIP, not as a pass.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const scripts = join(here, "..", "..", "scripts");
const work = join(here, "..", "..", "tmp", "canary");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

let passed = 0;
let failed = 0;
let skipped = 0;
function result(label, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${label}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`);
  }
}
function skippedGate(label, why) {
  skipped += 1;
  console.log(`SKIP  ${label} (${why})`);
}
function node(args, env = {}) {
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120000, env: { ...process.env, ...env } });
  return { status: run.status, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}
function chrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? "";
}

// The fixture server runs in its own process: the gates below are spawned with
// spawnSync, which blocks this event loop, so a server inside this process could
// never answer them.
const fixture = spawn(process.execPath, [join(here, "server.mjs")], {
  env: { ...process.env, CANARY_PORT: "0" },
  stdio: ["ignore", "pipe", "pipe"],
});
let fixtureOutput = "";
fixture.stdout.on("data", (chunk) => (fixtureOutput += chunk));
fixture.stderr.on("data", (chunk) => (fixtureOutput += chunk));
let port = 0;
for (let attempt = 0; attempt < 100; attempt += 1) {
  const match = /canary on http:\/\/127\.0\.0\.1:(\d+)/.exec(fixtureOutput);
  if (match) {
    port = Number(match[1]);
    break;
  }
  await new Promise((done) => setTimeout(done, 100));
}
if (!port) {
  fixture.kill();
  throw new Error(`canary server did not start: ${fixtureOutput.slice(-300)}`);
}
const base = `http://127.0.0.1:${port}`;
try {
  // 0. UI/API coverage gate: endpoint inventory, route, and matrix must agree.
  const apiUi = { routes: [{ name: "items", network: { apiRequests: [{ method: "GET", path: "/api/items", status: 200 }] } }] };
  const apiMatrix = { checks: [{ label: "items list", pass: true }] };
  const apiContract = { endpoints: [{ name: "items list", method: "GET", path: "/api/items", expectedStatuses: [200], uiRoutes: ["items"], matrixChecks: ["items list"] }] };
  const apiSpec = { openapi: "3.0.0", paths: { "/api/items": { get: { operationId: "listItems" } } } };
  writeFileSync(join(work, "api-ui.json"), JSON.stringify(apiUi));
  writeFileSync(join(work, "api-matrix.json"), JSON.stringify(apiMatrix));
  writeFileSync(join(work, "api-contract.json"), JSON.stringify(apiContract));
  writeFileSync(join(work, "api-spec.json"), JSON.stringify(apiSpec));
  const apiArgs = [
    join(scripts, "check-ui-api.mjs"),
    "--ui", join(work, "api-ui.json"),
    "--matrix", join(work, "api-matrix.json"),
    "--contract", join(work, "api-contract.json"),
    "--spec", join(work, "api-spec.json"),
  ];
  const apiClean = node(apiArgs);
  result("UI/API gate accepts a declared observed endpoint with passing matrix evidence", apiClean.status === 0 && apiClean.out.includes("0 UI/API coverage violation"), apiClean.out.slice(-200));
  writeFileSync(join(work, "api-ui.json"), JSON.stringify({ routes: [{ name: "items", network: { apiRequests: [{ method: "GET", path: "/api/items", status: 500 }] } }] }));
  const apiBroken = node(apiArgs);
  result("UI/API gate rejects a status mismatch", apiBroken.status === 1 && apiBroken.out.includes("expected 200"), apiBroken.out.slice(-200));
  writeFileSync(join(work, "api-spec.json"), JSON.stringify({
    ...apiSpec,
    paths: { ...apiSpec.paths, "/api/items": { ...apiSpec.paths["/api/items"], delete: { operationId: "deleteItem" } } },
  }));
  const apiSpecBroken = node(apiArgs);
  result("UI/API gate rejects an OpenAPI operation missing from the contract", apiSpecBroken.status === 1 && apiSpecBroken.out.includes('operation "deleteItem" is not declared'), apiSpecBroken.out.slice(-200));

  // 1. Shape gate: a type change must be breaking.
  const baseShapes = { generatedAt: new Date().toISOString(), shapes: { items: { type: "object", keys: { items: { type: "array", items: { type: "object", keys: { id: { type: "number" } } } } } } } };
  const changedShapes = { generatedAt: new Date().toISOString(), shapes: { items: { type: "object", keys: { items: { type: "array", items: { type: "object", keys: { id: { type: "string" } } } } } } } };
  writeFileSync(join(work, "base-shapes.json"), JSON.stringify(baseShapes));
  writeFileSync(join(work, "changed-shapes.json"), JSON.stringify(changedShapes));
  const manifest = { baseUrl: base, requests: [{ name: "items", path: "/api/items" }] };
  writeFileSync(join(work, "shapes.json"), JSON.stringify(manifest));
  const changed = node([join(scripts, "snapshot-shape.mjs"), "--manifest", join(work, "shapes.json"), "--out", join(work, "snapshot.json"), "--compare", join(work, "changed-shapes.json")]);
  result("shape gate rejects a changed type", changed.status === 1 && changed.out.includes("BREAKING"), changed.out.slice(-200));
  const clean = node([join(scripts, "snapshot-shape.mjs"), "--manifest", join(work, "shapes.json"), "--out", join(work, "snapshot2.json"), "--compare", join(work, "base-shapes.json")]);
  result("shape gate accepts the clean shape", clean.status === 0, clean.out.slice(-200));

  // 2. Budget gate.
  const perf = { performance: { "GET /api/items": { path: "/api/items", medianMs: 180, p95Ms: 250, maxMs: 300, samples: 10 } } };
  writeFileSync(join(work, "perf.json"), JSON.stringify(perf));
  writeFileSync(join(work, "budget.json"), JSON.stringify({ default: { p95Ms: 50 } }));
  const budget = node([join(scripts, "check-budgets.mjs"), "--evidence", join(work, "perf.json"), "--budgets", join(work, "budget.json")]);
  result("budget gate rejects a breach", budget.status === 1 && budget.out.includes("BREACH"), budget.out.slice(-200));

  // 3. Secret gate and its allowlist.
  writeFileSync(join(work, "leak.txt"), ['const pass', 'word = "canary-secret-value";'].join(""));
  const scan = node([join(scripts, "scan-sensitive.mjs"), work]);
  result("scanner rejects a literal secret", scan.status === 1 && scan.out.includes("ERROR"), scan.out.slice(-200));
  writeFileSync(join(work, "scan-allow.json"), JSON.stringify({ allow: [{ file: "leak.txt", pattern: "literal secret assignment", reason: "canary fixture" }] }));
  const allowed = node([join(scripts, "scan-sensitive.mjs"), work, "--allow", join(work, "scan-allow.json")]);
  result("allowlist exempts a documented literal", allowed.status === 0 && allowed.out.includes("allowed"), allowed.out.slice(-200));
  writeFileSync(join(work, "scan-allow-bad.json"), JSON.stringify({ allow: [{ file: "leak.txt", pattern: "literal secret assignment" }] }));
  const noReason = node([join(scripts, "scan-sensitive.mjs"), work, "--allow", join(work, "scan-allow-bad.json")]);
  result("a rule without a reason is ignored", noReason.status === 1, noReason.out.slice(-200));

  // 4. Freeze gate: the tree moved after the freeze.
  mkdirSync(join(work, "tree"), { recursive: true });
  writeFileSync(join(work, "tree", "a.txt"), "one");
  writeFileSync(join(work, "freeze-config.json"), JSON.stringify({ include: ["tree"], exclude: [] }));
  node([join(scripts, "freeze.mjs"), "--root", work, "--config", join(work, "freeze-config.json"), "--out", join(work, "freeze.json")]);
  const unchanged = node([join(scripts, "freeze.mjs"), "--root", work, "--config", join(work, "freeze-config.json"), "--out", join(work, "freeze2.json"), "--compare", join(work, "freeze.json"), "--fail-on-change"]);
  result("freeze accepts an unchanged tree", unchanged.status === 0, unchanged.out.slice(-200));
  writeFileSync(join(work, "tree", "a.txt"), "two");
  const moved = node([join(scripts, "freeze.mjs"), "--root", work, "--config", join(work, "freeze-config.json"), "--out", join(work, "freeze3.json"), "--compare", join(work, "freeze.json"), "--fail-on-change"]);
  result("freeze rejects a tree that moved", moved.status === 1 && moved.out.includes("MODIFIED"), moved.out.slice(-200));

  // 5. Growth gate: a measured scaling breach.
  writeFileSync(join(work, "growth-base.json"), JSON.stringify({ performance: { list: { p95Ms: 12 } } }));
  writeFileSync(join(work, "growth-scaled.json"), JSON.stringify({ performance: { list: { p95Ms: 190 } } }));
  writeFileSync(join(work, "growth.json"), JSON.stringify({ budgetP95Ms: 100, factor: 10, base: { evidence: join(work, "growth-base.json") }, scaled: { evidence: join(work, "growth-scaled.json") }, endpoints: ["list"] }));
  const growth = node([join(scripts, "growth.mjs"), "--config", join(work, "growth.json"), "--out", join(work, "growth-out.json")]);
  result("growth gate rejects a scaling breach", growth.status === 1 && growth.out.includes("breach"), growth.out.slice(-200));

  // 6. Report gate: a fixed finding that the ledger says is open.
  writeFileSync(join(work, "ledger.md"), "# Ledger\n\n## Still open\n\n| ID | Defect | Severity | Recommendation |\n| --- | --- | --- | --- |\n| C-01 | canary | low | fix it |\n");
  writeFileSync(join(work, "evidence.json"), JSON.stringify({ totals: { checks: 1, passed: 1 }, checks: [{ area: "a", label: "b", pass: true }], areas: [{ area: "a", pass: 1, total: 1 }], performance: {} }));
  writeFileSync(join(work, "scenario.json"), JSON.stringify({ findings: [{ id: "C-01", title: "canary", severity: "low", status: "fixed" }] }));
  const report = node([
    join(scripts, "build-report.mjs"),
    "--evidence", join(work, "evidence.json"),
    "--scenario", join(work, "scenario.json"),
    "--ledger", join(work, "ledger.md"),
    "--out-md", join(work, "report.md"),
    "--out-html", join(work, "report.html"),
  ]);
  result("report gate rejects a ledger mismatch", report.status === 1 && report.out.includes("PROBLEM"), report.out.slice(-300));

  // 7. Run orchestrator: fail-fast and evidence expectation.
  writeFileSync(
    join(work, "run.json"),
    JSON.stringify({
      steps: [
        { name: "ok", command: `${process.execPath} -e "process.exit(0)"` },
        { name: "bad", command: `${process.execPath} -e "process.exit(3)"` },
        { name: "never", command: `${process.execPath} -e "process.exit(0)"` },
      ],
    }),
  );
  const run = node([join(scripts, "run.mjs"), "--config", join(work, "run.json"), "--out", join(work, "run-manifest.json")]);
  const manifestText = readFileSync(join(work, "run-manifest.json"), "utf8");
  result("run stops at the first failing step", run.status === 1 && !manifestText.includes('"never"'), run.out.slice(-200));

  // 8. Security headers gate: bare responses and unflagged cookies fail,
  // a hardened response passes.
  writeFileSync(join(work, "headers-bare.json"), JSON.stringify({ baseUrl: base, checks: [{ name: "page", path: "/page" }] }));
  const bareHeaders = node([join(scripts, "security-headers.mjs"), "--config", join(work, "headers-bare.json")]);
  result("security headers reject a bare page", bareHeaders.status === 1 && bareHeaders.out.includes("content-security-policy"), bareHeaders.out.slice(-200));
  writeFileSync(join(work, "headers-secure.json"), JSON.stringify({ baseUrl: base, checks: [{ name: "secure", path: "/secure" }, { name: "bad cookie", path: "/bad-cookie" }] }));
  const secureHeaders = node([join(scripts, "security-headers.mjs"), "--config", join(work, "headers-secure.json")]);
  result("security headers reject an unflagged cookie but pass the hardened route", secureHeaders.status === 1 && secureHeaders.out.includes("HttpOnly") && secureHeaders.out.includes("PASS  secure"), secureHeaders.out.slice(-300));

  // 9. Coverage gate: a matrix that shrank (area gone, total below the
  // baseline) must fail even when every remaining check passes.
  writeFileSync(join(work, "coverage-evidence.json"), JSON.stringify({ totals: { checks: 5, passed: 5, failed: 0 }, areas: [{ area: "auth", pass: 5, total: 5 }], checks: [] }));
  writeFileSync(join(work, "coverage.json"), JSON.stringify({ minTotal: 12, areas: { auth: { min: 5 }, probes: { min: 4 } } }));
  const coverage = node([join(scripts, "check-coverage.mjs"), "--evidence", join(work, "coverage-evidence.json"), "--coverage", join(work, "coverage.json")]);
  result("coverage gate rejects a shrunken matrix", coverage.status === 1 && coverage.out.includes("missing") && coverage.out.includes("baseline"), coverage.out.slice(-300));

  // 10. Gallery gate: a screenshot older than the freeze fails; removing
  // it leaves a gallery the gate accepts.
  mkdirSync(join(work, "gallery", "shots"), { recursive: true });
  mkdirSync(join(work, "gallery", "tree"), { recursive: true });
  writeFileSync(join(work, "gallery", "tree", "a.txt"), "one");
  writeFileSync(join(work, "gallery", "freeze-config.json"), JSON.stringify({ include: ["tree"], exclude: [] }));
  node([join(scripts, "freeze.mjs"), "--root", join(work, "gallery"), "--config", join(work, "gallery", "freeze-config.json"), "--out", join(work, "gallery", "freeze.json")]);
  const galleryManifest = JSON.parse(readFileSync(join(work, "gallery", "freeze.json"), "utf8"));
  writeFileSync(join(work, "gallery", "shots", "old.png"), "x");
  const oldShotAt = new Date(Date.parse(galleryManifest.generatedAt) - 3600000);
  utimesSync(join(work, "gallery", "shots", "old.png"), oldShotAt, oldShotAt);
  writeFileSync(join(work, "gallery", "shots", "fresh.png"), "x");
  const staleGallery = node([join(scripts, "check-gallery.mjs"), "--freeze", join(work, "gallery", "freeze.json"), "--shots", join(work, "gallery", "shots")]);
  result("gallery gate rejects a screenshot older than the freeze", staleGallery.status === 1 && staleGallery.out.includes("old.png"), staleGallery.out.slice(-200));
  rmSync(join(work, "gallery", "shots", "old.png"));
  const freshGallery = node([join(scripts, "check-gallery.mjs"), "--freeze", join(work, "gallery", "freeze.json"), "--shots", join(work, "gallery", "shots")]);
  result("gallery gate accepts screenshots newer than the freeze", freshGallery.status === 0, freshGallery.out.slice(-200));

  // 11. Browser gates, only when Chrome exists.
  if (!chrome()) {
    skippedGate("sweep flags an unnamed control", "Chrome not available");
    skippedGate("a11y flags low contrast and reflow", "Chrome not available");
    skippedGate("UI audit flags broken, clipped and stuck-loading UI", "Chrome not available");
  } else {
    writeFileSync(
      join(work, "canary-routes.json"),
      JSON.stringify({ baseUrl: base, login: { path: "/" }, routes: [{ name: "canary", path: "/page", auth: false, marker: "h1" }] }),
    );
    const sweep = node([join(scripts, "sweep.mjs"), "--base", base, "--routes", join(work, "canary-routes.json"), "--out", join(work, "sweep.json"), "--shots", join(work, "shots")]);
    result("sweep flags an unnamed control", sweep.status === 1 && sweep.out.includes("unnamed=1"), sweep.out.slice(-300));
    const a11y = node([join(scripts, "a11y.mjs"), "--base", base, "--routes", join(work, "canary-routes.json"), "--out", join(work, "a11y.json"), "--reflow", "320"]);
    const a11yPayload = existsSync(join(work, "a11y.json")) ? JSON.parse(readFileSync(join(work, "a11y.json"), "utf8")) : null;
    const contrastFound = a11yPayload?.routes?.[0]?.contrast?.failureCount > 0;
    const reflowFound = a11yPayload?.routes?.[0]?.reflow?.overflow > 0;
    result("a11y flags low contrast and reflow", a11y.status === 1 && contrastFound && reflowFound, { contrastFound, reflowFound });
    writeFileSync(join(work, "ui-audit-routes.json"), JSON.stringify({
      baseUrl: base,
      routes: [{ name: "canary-ui", path: "/page", marker: "h1" }],
      uiAudit: { settleMs: 150 },
    }));
    const uiAudit = node([
      join(scripts, "ui-audit.mjs"),
      "--base", base,
      "--routes", join(work, "ui-audit-routes.json"),
      "--out", join(work, "ui-audit.json"),
    ]);
    const uiPayload = existsSync(join(work, "ui-audit.json")) ? JSON.parse(readFileSync(join(work, "ui-audit.json"), "utf8")) : null;
    const issueKinds = new Set(uiPayload?.routes?.[0]?.issues?.map((issue) => issue.kind) ?? []);
    result(
      "UI audit flags broken image, clipped content and stuck loading",
      uiAudit.status === 1 && issueKinds.has("broken-image") && issueKinds.has("clipped") && issueKinds.has("stuck-loading"),
      [...issueKinds],
    );
  }
} finally {
  fixture.kill();
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) process.exit(1);
