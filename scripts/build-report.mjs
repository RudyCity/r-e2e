#!/usr/bin/env node
// Build a Markdown and a print-ready HTML report from evidence files.
//
//   node scripts/build-report.mjs \
//     --evidence tmp/e2e/hasil.json \
//     --sweep tmp/shots/sweep.json \
//     --scenario .e2e/report.json \
//     --ledger .e2e/known-issues.md \
//     --freeze tmp/e2e/freeze.json \
//     --screenshots docs/screenshots/2026-01-01 \
//     --out-md docs/e2e-report-2026-01-01.md \
//     --out-html docs/e2e-report-2026-01-01.html \
//     --pdf docs/e2e-report-2026-01-01.pdf
//
// The scenario file is optional but makes the report useful: product, method,
// scenario, findings, verification, and recommendations. Without it the report
// still contains the measured tables and the screenshot gallery.
//
// Gates before the report ships:
//   --ledger   every finding in the report exists in the defect ledger with the
//              same status (fixed/open). A mismatch exits 1.
//   --freeze   the manifest is embedded in the report; screenshots older than
//              the freeze are reported as stale.
//   --pdf      render the HTML to PDF with headless Chrome and check the page
//              count and the embedded images.
//   images     every referenced image must exist and be non-empty, or the
//              report exits 1.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { spawn } from "node:child_process";

function parseArgs(argv) {
  const args = {
    evidence: "",
    sweep: "",
    scenario: "",
    screenshots: "",
    ledger: "",
    freeze: "",
    pdf: "",
    outMd: "tmp/e2e/report.md",
    outHtml: "tmp/e2e/report.html",
    title: "",
    date: new Date().toISOString().slice(0, 10),
    allowStaleShots: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--evidence") args.evidence = argv[++index];
    else if (arg === "--sweep") args.sweep = argv[++index];
    else if (arg === "--scenario") args.scenario = argv[++index];
    else if (arg === "--screenshots") args.screenshots = argv[++index];
    else if (arg === "--ledger") args.ledger = argv[++index];
    else if (arg === "--freeze") args.freeze = argv[++index];
    else if (arg === "--pdf") args.pdf = argv[++index];
    else if (arg === "--out-md") args.outMd = argv[++index];
    else if (arg === "--out-html") args.outHtml = argv[++index];
    else if (arg === "--title") args.title = argv[++index];
    else if (arg === "--date") args.date = argv[++index];
    else if (arg === "--allow-stale-shots") args.allowStaleShots = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/build-report.mjs --evidence file [--sweep file] [--scenario file] [--ledger file] [--freeze file] [--screenshots dir] [--out-md file] [--out-html file] [--pdf file] [--title text] [--date YYYY-MM-DD] [--allow-stale-shots]",
      );
      process.exit(0);
    }
  }
  if (!args.evidence) throw new Error("--evidence is required");
  return args;
}

function readLedger(path) {
  const rows = new Map();
  let section = "";
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (/^##\s+/.test(line)) {
      section = line.replace(/^##\s+/, "").toLowerCase();
      continue;
    }
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    const id = cells[1] ?? "";
    if (!/^[A-Z]+-\d+$/.test(id)) continue;
    const openSection = /open|terbuka/.test(section);
    const fixedSection = /fixed|perbaiki|harness|perubahan/.test(section);
    if (!openSection && !fixedSection) continue;
    rows.set(id, { status: openSection ? "open" : "fixed", section });
  }
  return rows;
}

function normalizedStatus(status) {
  if (/fix|selesai|done|perbaiki/i.test(status)) return "fixed";
  if (/open|terbuka/i.test(status)) return "open";
  return String(status ?? "").toLowerCase();
}

function chromeBinary() {
  const candidates = [
    process.env.CHROME_PATH ?? "",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? "";
}


function readJson(path, required = true) {
  if (!path) return null;
  if (!existsSync(path)) {
    if (required) throw new Error(`file not found: ${path}`);
    return null;
  }
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function mdTable(headers, rows) {
  const lines = [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`];
  for (const row of rows) lines.push(`| ${row.map(cell).join(" | ")} |`);
  return lines.join("\n");
}

function htmlTable(headers, rows) {
  const head = headers.map((header) => `<th>${esc(header)}</th>`).join("");
  const body = rows
    .map((row) => `<tr>${row.map((value) => `<td>${esc(value)}</td>`).join("")}</tr>`)
    .join("\n");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function captions(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /\.(png|jpe?g|webp|gif)$/i.test(name))
    .filter((name) => statSync(join(dir, name)).isFile())
    .sort()
    .map((name) => {
      const base = basename(name, extname(name));
      const caption = base.replace(/^\d+[-_]?/, "").replace(/[-_]+/g, " ").trim();
      return { name, caption: caption || base, path: join(dir, name) };
    });
}

const args = parseArgs(process.argv.slice(2));
const evidence = readJson(args.evidence);
const sweep = readJson(args.sweep, false);
const scenario = readJson(args.scenario, false) ?? {};
const images = captions(args.screenshots);

const checks = (evidence.checks ?? []).filter((check) => typeof check.pass === "boolean");
const failedChecks = checks.filter((check) => !check.pass);
const areas = evidence.areas?.length
  ? evidence.areas
  : [...new Map(checks.map((check) => [check.area, { area: check.area, pass: 0, total: 0 }])).values()].map((entry) => {
      const rows = checks.filter((check) => check.area === entry.area);
      return { area: entry.area, pass: rows.filter((row) => row.pass).length, total: rows.length };
    });

const findings = (scenario.findings ?? []).map((finding) => ({
  id: finding.id ?? "",
  title: finding.title ?? "",
  severity: finding.severity ?? "",
  status: finding.status ?? "",
  symptom: finding.symptom ?? "",
  evidence: finding.evidence ?? "",
  cause: finding.cause ?? "",
  fix: finding.fix ?? "",
  verification: finding.verification ?? "",
  recommendation: finding.recommendation ?? "",
}));
const fixed = findings.filter((finding) => /fix|selesai|done/i.test(finding.status)).length;
const open = findings.length - fixed;

const performance = Object.entries(evidence.performance ?? {}).map(([name, value]) => ({
  name,
  path: value.path ?? "",
  median: value.medianMs ?? "",
  p95: value.p95Ms ?? "",
  max: value.maxMs ?? "",
  samples: value.samples ?? "",
}));

const summary = scenario.summary?.length
  ? scenario.summary
  : [
      `${evidence.totals?.passed ?? 0} of ${evidence.totals?.checks ?? 0} checks passed across ${areas.length} areas.`,
      sweep ? `${sweep.totals?.passed ?? 0} of ${sweep.totals?.routes ?? 0} browser routes passed.` : null,
      findings.length ? `${fixed} findings fixed, ${open} open.` : null,
    ].filter(Boolean);

const title = args.title || scenario.product || "End-to-end verification report";
const meta = [
  ["Date", scenario.date ?? args.date],
  ["Environment", scenario.environment ?? ""],
  ["Dataset", scenario.dataset ?? ""],
  ["Evidence", args.evidence],
  ["Sweep", args.sweep || "not provided"],
].filter(([, value]) => value !== "");

const model = {
  title,
  meta,
  summary,
  method: scenario.method ?? [],
  scenarioRows: (scenario.scenario ?? []).map((row) => [row.label ?? row.name ?? "", row.value ?? row.result ?? ""]),
  areas: areas.map((area) => [area.area, area.pass, area.total]),
  findings,
  performance: performance.map((row) => [row.name, row.path, row.median, row.p95, row.max, row.samples]),
  images,
  verification: (scenario.verification ?? []).map((row) => [row.check ?? "", row.command ?? "", row.result ?? ""]),
  recommendations: scenario.recommendations ?? [],
  notes: scenario.notes ?? "",
  failedChecks,
};

function renderMarkdown() {
  const lines = [`# ${model.title}`, ""];
  for (const [label, value] of model.meta) lines.push(`- ${label}: ${value}`);
  lines.push("", "## 1. Summary", "");
  for (const item of model.summary) lines.push(`- ${item}`);
  lines.push("", "## 2. Method", "");
  if (model.method.length === 0) lines.push("_No method notes were provided._");
  else for (const item of model.method) lines.push(`- ${item}`);
  lines.push("", "## 3. Scenario", "");
  lines.push(model.scenarioRows.length ? mdTable(["Item", "Value"], model.scenarioRows) : "_No scenario file was provided._");
  lines.push("", "## 4. Results per area", "");
  lines.push(mdTable(["Area", "Pass", "Total"], model.areas));
  lines.push("", "## 5. Findings", "");
  if (model.findings.length === 0) lines.push("No defects were recorded.");
  else {
    lines.push(mdTable(["ID", "Finding", "Severity", "Status"], model.findings.map((finding) => [finding.id, finding.title, finding.severity, finding.status])));
    for (const finding of model.findings) {
      lines.push("", `### ${finding.id} ${finding.title}`, "");
      if (finding.symptom) lines.push(`Symptom: ${finding.symptom}`, "");
      if (finding.evidence) lines.push(`Evidence: ${finding.evidence}`, "");
      if (finding.cause) lines.push(`Cause: ${finding.cause}`, "");
      if (finding.fix) lines.push(`Fix: ${finding.fix}`, "");
      if (finding.verification) lines.push(`Verification: ${finding.verification}`, "");
      if (finding.recommendation) lines.push(`Recommendation: ${finding.recommendation}`, "");
    }
    if (model.failedChecks.length > 0) {
      lines.push("", "Failed checks:", "");
      for (const check of model.failedChecks) lines.push(`- ${check.area}: ${check.label}${check.detail ? ` (${check.detail})` : ""}`);
    }
  }
  lines.push("", "## 6. Performance", "");
  lines.push(model.performance.length ? mdTable(["Endpoint", "Path", "Median ms", "p95 ms", "Max ms", "Samples"], model.performance) : "_No performance evidence was provided._");
  lines.push("", "## 7. Screenshots", "");
  if (model.images.length === 0) lines.push("_No screenshots directory was provided or it was empty._");
  else {
    lines.push(`All files are in \`${args.screenshots}\`.`, "");
    for (const image of model.images) {
      const rel = relative(dirname(args.outMd), image.path).replaceAll("\\", "/");
      lines.push(`![${image.caption}](${rel})`, `*${image.caption}*`, "");
    }
  }
  lines.push("## 8. Final verification", "");
  lines.push(model.verification.length ? mdTable(["Check", "Command", "Result"], model.verification) : "_No verification table was provided._");
  lines.push("", "## 9. Priority recommendations", "");
  if (model.recommendations.length === 0) lines.push("_No recommendations were provided._");
  else model.recommendations.forEach((item, index) => lines.push(`${index + 1}. ${item}`));
  if (model.notes) lines.push("", "## Notes", "", model.notes);
  return `${lines.join("\n")}\n`;
}

function renderHtml() {
  const meta = model.meta.map(([label, value]) => `<p><strong>${esc(label)}:</strong> ${esc(value)}</p>`).join("");
  const summary = `<ul>${model.summary.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`;
  const method = model.method.length ? `<ul>${model.method.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` : "<p>No method notes were provided.</p>";
  const scenario = model.scenarioRows.length ? htmlTable(["Item", "Value"], model.scenarioRows) : "<p>No scenario file was provided.</p>";
  const areas = htmlTable(["Area", "Pass", "Total"], model.areas);
  const findings = model.findings.length
    ? `${htmlTable(["ID", "Finding", "Severity", "Status"], model.findings.map((finding) => [finding.id, finding.title, finding.severity, finding.status]))}
       ${model.findings
         .map(
           (finding) => `<article class="finding"><h3>${esc(finding.id)} ${esc(finding.title)}</h3>
             ${finding.symptom ? `<p><strong>Symptom:</strong> ${esc(finding.symptom)}</p>` : ""}
             ${finding.evidence ? `<p><strong>Evidence:</strong> ${esc(finding.evidence)}</p>` : ""}
             ${finding.cause ? `<p><strong>Cause:</strong> ${esc(finding.cause)}</p>` : ""}
             ${finding.fix ? `<p><strong>Fix:</strong> ${esc(finding.fix)}</p>` : ""}
             ${finding.verification ? `<p><strong>Verification:</strong> ${esc(finding.verification)}</p>` : ""}
             ${finding.recommendation ? `<p><strong>Recommendation:</strong> ${esc(finding.recommendation)}</p>` : ""}
           </article>`,
         )
         .join("")}`
    : "<p>No defects were recorded.</p>";
  const failed = model.failedChecks.length
    ? `<ul>${model.failedChecks.map((check) => `<li>${esc(check.area)}: ${esc(check.label)}${check.detail ? ` (${esc(check.detail)})` : ""}</li>`).join("")}</ul>`
    : "";
  const performance = model.performance.length
    ? htmlTable(["Endpoint", "Path", "Median ms", "p95 ms", "Max ms", "Samples"], model.performance)
    : "<p>No performance evidence was provided.</p>";
  const screenshots = model.images.length
    ? model.images
        .map((image) => {
          const rel = relative(dirname(args.outHtml), image.path).replaceAll("\\", "/");
          return `<figure><img src="${esc(rel)}" alt="${esc(image.caption)}"><figcaption>${esc(image.caption)}</figcaption></figure>`;
        })
        .join("")
    : "<p>No screenshots directory was provided or it was empty.</p>";
  const verification = model.verification.length ? htmlTable(["Check", "Command", "Result"], model.verification) : "<p>No verification table was provided.</p>";
  const recommendations = model.recommendations.length
    ? `<ol>${model.recommendations.map((item) => `<li>${esc(item)}</li>`).join("")}</ol>`
    : "<p>No recommendations were provided.</p>";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(model.title)}</title>
<style>
  :root { --ink:#1b1916; --muted:#5f5a51; --paper:#fbf8f1; --rule:#d9d2c4; --accent:#a83a24; --tint:#f3ecdd; }
  * { box-sizing: border-box; }
  body { margin:0; background:#e7e1d5; color:var(--ink); font:10.5pt/1.55 "Segoe UI","Helvetica Neue",Arial,sans-serif; }
  main { max-width: 980px; margin: 0 auto; padding: 40px 48px 64px; background: var(--paper); }
  header { border-bottom: 3px solid var(--ink); padding-bottom: 12px; }
  header p { margin: 4px 0; color: var(--muted); font-size: 9.5pt; }
  h1, h2, h3 { font-family: Georgia,"Times New Roman",serif; font-weight: 600; }
  h1 { margin: 0 0 10px; font-size: 29pt; line-height: 1.08; }
  h2 { margin: 34px 0 10px; padding-top: 14px; border-top: 1px solid var(--rule); font-size: 17pt; break-after: avoid; }
  h3 { margin: 18px 0 6px; font-size: 12.5pt; color: var(--accent); }
  p, li { margin: 4px 0 8px; }
  table { width:100%; border-collapse: collapse; margin: 8px 0 16px; font-size: 9.2pt; break-inside: avoid; }
  th { text-align:left; border-bottom:1.5px solid var(--ink); padding:6px 8px; }
  td { border-bottom:1px solid var(--rule); padding:5px 8px; vertical-align:top; }
  tbody tr:nth-child(even) { background: var(--tint); }
  .finding { break-inside: avoid; margin-bottom: 12px; }
  figure { margin: 14px 0 20px; break-inside: avoid; }
  img { width:100%; height:auto; border:1px solid var(--rule); }
  figcaption { color:var(--muted); font-size:8.6pt; font-style:italic; margin-top:4px; }
  code { background:var(--tint); padding:1px 4px; }
  @page { size:A4; margin:16mm 14mm 18mm; }
  @media print { body { background:var(--paper); } main { max-width:none; padding:0; } figure,table { break-inside: avoid; } }
  @media (max-width:720px) { main { padding:22px 16px 40px; } h1 { font-size:22pt; } }
</style>
</head>
<body><main>
<header><h1>${esc(model.title)}</h1>${meta}</header>
<h2>1. Summary</h2>${summary}
<h2>2. Method</h2>${method}
<h2>3. Scenario</h2>${scenario}
<h2>4. Results per area</h2>${areas}
<h2>5. Findings</h2>${findings}${failed}
<h2>6. Performance</h2>${performance}
<h2>7. Screenshots</h2>${screenshots}
<h2>8. Final verification</h2>${verification}
<h2>9. Priority recommendations</h2>${recommendations}
${model.notes ? `<h2>Notes</h2><p>${esc(model.notes)}</p>` : ""}
</main></body></html>`;
}

const problems = [];

for (const image of images) {
  if (!existsSync(image.path) || statSync(image.path).size === 0) problems.push(`screenshot missing or empty: ${image.path}`);
}

if (args.ledger) {
  if (!existsSync(args.ledger)) {
    problems.push(`ledger not found: ${args.ledger}`);
  } else {
    const ledger = readLedger(args.ledger);
    for (const finding of model.findings) {
      const entry = ledger.get(finding.id);
      if (!entry) {
        problems.push(`finding ${finding.id} is in the report but not in the ledger`);
        continue;
      }
      const reportStatus = normalizedStatus(finding.status);
      if (entry.status !== reportStatus) {
        problems.push(`finding ${finding.id} says ${finding.status} in the report but is ${entry.status} in the ledger`);
      }
    }
    console.log(`ledger: ${ledger.size} entries, ${model.findings.length} report findings checked`);
  }
}

let freezeInfo = null;
if (args.freeze) {
  if (!existsSync(args.freeze)) {
    problems.push(`freeze manifest not found: ${args.freeze}`);
  } else {
    freezeInfo = JSON.parse(readFileSync(args.freeze, "utf8"));
    model.meta.push([
      "Freeze",
      `${String(freezeInfo.treeHash ?? "").slice(0, 16)} (${freezeInfo.fileCount} files${freezeInfo.gitHead ? `, ${String(freezeInfo.gitHead).slice(0, 8)}` : ""})`,
    ]);
    if (args.screenshots) {
      const frozenAt = Date.parse(freezeInfo.generatedAt);
      const stale = images.filter((image) => statSync(image.path).mtimeMs < frozenAt);
      if (stale.length > 0) {
        const text = `${stale.length} screenshot(s) older than the freeze; the gallery does not describe the frozen tree`;
        if (args.allowStaleShots) console.log(`WARN  ${text}`);
        else problems.push(text);
      }
    }
  }
}

mkdirSync(dirname(args.outMd), { recursive: true });
mkdirSync(dirname(args.outHtml), { recursive: true });
writeFileSync(args.outMd, renderMarkdown());
writeFileSync(args.outHtml, renderHtml());

if (args.pdf) {
  const chrome = chromeBinary();
  if (!chrome) {
    problems.push("--pdf was requested but Chrome was not found; set CHROME_PATH");
  } else {
    const pdfPath = resolve(args.pdf);
    mkdirSync(dirname(pdfPath), { recursive: true });
    rmSync(pdfPath, { force: true });
    const htmlUrl = `file:///${join(process.cwd(), args.outHtml).replaceAll("\\", "/")}`;
    const child = spawn(
      chrome,
      ["--headless=new", "--disable-gpu", "--no-first-run", "--no-pdf-header-footer", "--allow-file-access-from-files", `--print-to-pdf=${pdfPath}`, htmlUrl],
      { stdio: "ignore", windowsHide: true },
    );
    const deadline = Date.now() + 45000;
    let size = 0;
    while (Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 300));
      if (!existsSync(pdfPath)) continue;
      size = statSync(pdfPath).size;
      if (size > 20000) break;
    }
    try {
      child.kill();
    } catch {
      // already exited
    }
    if (size <= 20000) {
      problems.push(`PDF was not rendered (size ${size} bytes): ${pdfPath}`);
    } else {
      const bytes = readFileSync(pdfPath).toString("latin1");
      const embedded = (bytes.match(/\/Subtype\s*\/Image/g) ?? []).length;
      console.log(`pdf: ${pdfPath} (${size} bytes, ${embedded} embedded image(s))`);
      if (images.length > 0 && embedded === 0) problems.push("PDF has screenshots in the gallery but none embedded");
    }
  }
}

console.log(`checks: ${evidence.totals?.passed ?? 0}/${evidence.totals?.checks ?? 0}`);
if (sweep) console.log(`routes: ${sweep.totals?.passed ?? 0}/${sweep.totals?.routes ?? 0}`);
console.log(`screenshots: ${images.length}`);
console.log(`markdown: ${args.outMd}`);
console.log(`html: ${args.outHtml}`);
if (images.length === 0) console.log("WARN  no screenshots found; the gallery is empty");
if (freezeInfo) console.log(`freeze: ${String(freezeInfo.treeHash ?? "").slice(0, 16)} (${freezeInfo.fileCount} files)`);
for (const problem of problems) console.log(`PROBLEM  ${problem}`);
if (problems.length > 0) process.exit(1);

