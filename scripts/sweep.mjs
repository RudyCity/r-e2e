#!/usr/bin/env node
// Config-driven browser sweep. The default engine launches Chrome directly over
// the DevTools protocol; `--engine agent` keeps the old agent-browser path.
//
//   node scripts/sweep.mjs --base http://127.0.0.1:3000 \
//     --routes .e2e/routes.json --out tmp/shots/sweep.json \
//     --shots tmp/shots --sign-in
//
// Credentials come from E2E_USER and E2E_PASS, never from the route file.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { launchBrowser, preflight, resolveBase } from "./lib/browser.mjs";
import { createAgent } from "./lib/agent.mjs";
import { apiRequestEvidence, summarizeNetwork } from "./lib/network.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    routes: ".e2e/routes.json",
    out: "tmp/shots/sweep.json",
    shots: "tmp/shots",
    signIn: false,
    keepSession: false,
    viewport: "1440x900",
    baseline: "",
    engine: "cdp",
    bin: "agent-browser",
    vars: {},
    timeout: 60000,
    touch: false,
    timezone: "",
    locale: "",
    fixedTime: 0,
    colorScheme: "",
    reducedMotion: "",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--routes") args.routes = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--shots") args.shots = next();
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--baseline") args.baseline = next();
    else if (arg === "--engine") args.engine = next();
    else if (arg === "--bin") args.bin = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--timezone") args.timezone = next();
    else if (arg === "--locale") args.locale = next();
    else if (arg === "--fixed-time") args.fixedTime = Number(next());
    else if (arg === "--color-scheme") args.colorScheme = next();
    else if (arg === "--reduced-motion") args.reducedMotion = next();
    else if (arg === "--touch") args.touch = true;
    else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--keep-session") args.keepSession = true;
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/sweep.mjs --base URL [--routes file] [--out file] [--shots dir] [--sign-in] [--keep-session] [--viewport 1440x900] [--touch] [--timezone Asia/Jakarta] [--locale id-ID] [--fixed-time ms] [--baseline previous.json] [--engine cdp|agent] [--var name=value] [--timeout ms]",
      );
      process.exit(0);
    }
  }
  return args;
}

function substitute(value, vars) {
  return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

function measureExpression(marker, excludes, requiredSelectors) {
  return MEASURE.replace('"__MARKER__"', JSON.stringify(marker))
    .replaceAll("__EXCLUDE__", JSON.stringify(Array.isArray(excludes) ? excludes : []))
    .replaceAll("__REQUIRED_SELECTORS__", JSON.stringify(Array.isArray(requiredSelectors) ? requiredSelectors : []));
}

const MEASURE = `JSON.stringify((function () {
  var exclude = __EXCLUDE__;
  var named = function (element) {
    var name = (element.getAttribute("aria-label") || element.getAttribute("title") || element.getAttribute("alt") || element.innerText || "").trim();
    if (!name && element.labels && element.labels.length) name = "label";
    return name;
  };
  var small = Array.from(document.querySelectorAll("button,a[href]")).filter(function (element) {
    var rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && (rect.width < 44 || rect.height < 44);
  });
  return {
    path: location.pathname,
    title: document.title,
    h1: (document.querySelector("h1") || {}).innerText || null,
    navigationTiming: (function () {
      var entry = performance.getEntriesByType("navigation")[0];
      if (!entry) return null;
      return {
        responseStartMs: Math.round(entry.responseStart),
        domInteractiveMs: Math.round(entry.domInteractive),
        domContentLoadedMs: Math.round(entry.domContentLoadedEventEnd),
        loadEventMs: Math.round(entry.loadEventEnd),
      };
    })(),
    resourceAudit: (function () {
      var resources = performance.getEntriesByType("resource").filter(function (entry) {
        return entry.name.startsWith(location.origin + "/");
      }).map(function (entry) {
        var path;
        try { path = new URL(entry.name).pathname; } catch { path = "(unparsed)"; }
        return {
          path: path,
          kind: entry.initiatorType || "other",
          durationMs: Math.round(entry.duration),
          transferSize: Number(entry.transferSize || 0),
          decodedBodySize: Number(entry.decodedBodySize || 0)
        };
      });
      return {
        count: resources.length,
        transferSize: resources.reduce(function (sum, entry) { return sum + entry.transferSize; }, 0),
        largest: resources.slice().sort(function (a, b) { return b.transferSize - a.transferSize; }).slice(0, 10),
        slowest: resources.slice().sort(function (a, b) { return b.durationMs - a.durationMs; }).slice(0, 10)
      };
    })(),
    marker: Boolean(document.querySelector("__MARKER__")),
    missingRequiredSelectors: __REQUIRED_SELECTORS__.filter(function (selector) {
      var element = document.querySelector(selector);
      if (!element) return true;
      var style = getComputedStyle(element);
      var rect = element.getBoundingClientRect();
      return style.display === "none" || style.visibility === "hidden" || rect.width <= 0 || rect.height <= 0;
    }),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    imgNoAlt: Array.from(document.querySelectorAll("img")).filter(function (image) { return !image.hasAttribute("alt"); }).length,
    lang: (document.documentElement.lang || "").trim(),
    h1Count: document.querySelectorAll("h1").length,
    unnamedControls: Array.from(document.querySelectorAll("button,a[href],input,select,textarea")).filter(function (element) { return !named(element); }).length,
    duplicateIds: (function () {
      var seen = {}, duplicates = 0;
      Array.from(document.querySelectorAll("[id]")).forEach(function (element) {
        if (seen[element.id]) duplicates += 1;
        seen[element.id] = 1;
      });
      return duplicates;
    })(),
    smallTargets: small.length,
    smallTargetList: small.slice(0, 12).map(function (element) { return named(element).slice(0, 60) || "(tanpa label)"; }),
    coarse: matchMedia("(pointer: coarse)").matches,
    smallTargetsBlocking: (function () {
      var out = [];
      small.forEach(function (element) {
        // A control declared as excluded (a skip link, a keyboard-only jump)
        // is not a touch target. The routes file names it once.
        if (exclude.some(function (selector) { return element.matches(selector) || element.closest(selector); })) return;
        // A control below the fold has no viewport box until it is scrolled in,
        // so sample it at its resting place instead of reporting a false hit.
        element.scrollIntoView({ block: "center", inline: "center" });
        var rect = element.getBoundingClientRect();
        var cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
        var half = 21;
        var points = [
          [cx-half,cy],[cx+half,cy],[cx,cy-half],[cx,cy+half],
          [cx-half,cy-half],[cx+half,cy-half],[cx-half,cy+half],[cx+half,cy+half]
        ];
        var covered = points.every(function (point) {
          var hit = document.elementFromPoint(point[0], point[1]);
          return hit !== null && (hit === element || element.contains(hit));
        });
        if (!covered) out.push(named(element).slice(0, 60) || "(tanpa label)");
      });
      window.scrollTo(0, 0);
      return out;
    })()
  };
})())`;

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.routes, "utf8"));
if (config.apiOrigins !== undefined && !Array.isArray(config.apiOrigins)) {
  throw new TypeError("routes.apiOrigins must be an array of exact API origins");
}
const browserConfig = config.browser ?? {};
const rawBase = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!rawBase) throw new Error("set --base or baseUrl in the routes file");
const base = await resolveBase(rawBase);
apiRequestEvidence([], base, config.apiOrigins ?? []);
const vars = { ...(config.variables ?? {}), ...args.vars };
const engineConfig = {
  timezone: args.timezone || browserConfig.timezone || "",
  locale: args.locale || browserConfig.locale || "",
  fixedTime: args.fixedTime || Number(browserConfig.fixedTime ?? 0),
  colorScheme: args.colorScheme || browserConfig.colorScheme || "",
  reducedMotion: args.reducedMotion || browserConfig.reducedMotion || "",
  touch: args.touch || browserConfig.touch === true,
};

mkdirSync(resolve(args.shots), { recursive: true });
mkdirSync(dirname(resolve(args.out)), { recursive: true });

const [width, height] = args.viewport.split("x").map(Number);
const preflightResult = config.health ? await preflight(base, { healthPath: config.health }) : { problems: [] };
for (const problem of preflightResult.problems) console.log(`WARN  ${problem}`);
if (preflightResult.problems.length > 0) process.exitCode = 1;
const results = [];

async function runCdp() {
  const browser = await launchBrowser({ width, height });
  try {
    await browser.emulate({
      width,
      height,
      touch: engineConfig.touch,
      mobile: engineConfig.touch,
      timezone: engineConfig.timezone,
      locale: engineConfig.locale,
      colorScheme: engineConfig.colorScheme,
      reducedMotion: engineConfig.reducedMotion,
      fixedTimeMs: engineConfig.fixedTime,
    });

    if (args.signIn) {
      const login = config.login;
      if (!login?.path) throw new Error("routes file has no login block");
      const landed = await browser.signIn({
        baseUrl: base,
        path: login.path,
        userSelector: login.user ?? "input[name=username]",
        passSelector: login.pass ?? "input[type=password]",
        submitSelector: login.submit ?? "button[type=submit]",
        userValue: process.env.E2E_USER,
        passValue: process.env.E2E_PASS,
        settleMs: Number(login.settleMs ?? 2500),
      });
      console.log(`signed in, now at ${landed}`);
    } else if (!args.keepSession) {
      await browser.clearCookies();
    }

    for (const route of config.routes ?? []) {
      const path = substitute(route.path, vars);
      const target = `${base}${path}`;
      const marker = route.marker ?? "h1";
      browser.clearBuffers();
      let measure = null;
      try {
        await browser.goto(target, { path: path.split("?")[0], settleMs: Number(config.settleMs ?? browserConfig.settleMs ?? 900) });
        const excludes = [...(config.touchExclude ?? []), ...(route.touchExclude ?? [])];
        measure = await browser.evaluateJson(measureExpression(marker, excludes, route.requiredSelectors));
      } catch (error) {
        measure = null;
        browser.clearBuffers();
        console.log(`WARN  ${route.name}: ${error.message}`);
      }
      const errors = browser.errors();
      const requests = browser.requests();
      const network = summarizeNetwork(requests);
      const screenshot = resolve(join(args.shots, `${route.name}.png`));
      const redactSelectors = [...(config.redact ?? []), ...(route.redact ?? [])];
      if (redactSelectors.length > 0) await browser.redact(redactSelectors);
      try {
        await browser.screenshot(screenshot);
      } catch {
        // The route result already records the measurement failure.
      }

      const redirected = !measure || measure.path !== path.split("?")[0];
      const blocking = engineConfig.touch ? (measure?.smallTargetsBlocking ?? []) : [];
      const passed =
        Boolean(measure) &&
        !redirected &&
        measure.marker === true &&
        measure.overflow <= 0 &&
        measure.imgNoAlt === 0 &&
        measure.unnamedControls === 0 &&
        (measure.missingRequiredSelectors ?? []).length === 0 &&
        String(measure.lang ?? "").length > 0 &&
        errors.length === 0 &&
        network.serverErrors === 0 &&
        network.networkErrors === 0 &&
        blocking.length === 0;

      results.push({
        name: route.name,
        path,
        marker,
        finalUrl: await browser.url().catch(() => ""),
        redirected,
        ...measure,
        errors: errors.join("\n"),
        errorCount: errors.length,
        network: { ...network, apiRequests: apiRequestEvidence(requests, base, config.apiOrigins ?? []) },
        redacted: redactSelectors,
        touchBlocking: blocking,
        pass: passed,
        screenshot,
      });
      console.log(
        `${passed ? "PASS" : "FAIL"}  ${route.name}  redirected=${redirected} marker=${measure?.marker ?? "?"} missingRequired=${measure?.missingRequiredSelectors?.length ?? "?"} overflow=${measure?.overflow ?? "?"} unnamed=${measure?.unnamedControls ?? "?"} 5xx=${network.serverErrors} neterr=${network.networkErrors} errors=${errors.length}${engineConfig.touch ? ` small=${blocking.length}` : ""}`,
      );
    }
  } finally {
    await browser.close();
  }
}

async function runAgent() {
  const agent = createAgent({ bin: args.bin, timeout: args.timeout });
  agent.prime();
  if (!args.keepSession) agent.cookiesClear();
  agent.setViewport(width, height);
  if (args.signIn) {
    const login = config.login;
    if (!login?.path) throw new Error("routes file has no login block");
    const landed = await agent.signIn({
      baseUrl: base,
      path: login.path,
      userSelector: login.user ?? "input[name=username]",
      passSelector: login.pass ?? "input[type=password]",
      userValue: process.env.E2E_USER,
      passValue: process.env.E2E_PASS,
      settleMs: Number(login.settleMs ?? 2500),
    });
    console.log(`signed in, now at ${landed}`);
  }
  for (const route of config.routes ?? []) {
    const path = substitute(route.path, vars);
    const target = `${base}${path}`;
    const marker = route.marker ?? "h1";
    agent.networkClear();
    agent.open(target);
    let current = "";
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await agent.sleep(300);
      current = agent.url();
      if (current.split("?")[0] === target.split("?")[0]) break;
    }
    agent.run(["wait", "--load", "networkidle"]);
    await agent.sleep(250);
    let measure = null;
    try {
      const excludes = [...(config.touchExclude ?? []), ...(route.touchExclude ?? [])];
      measure = agent.evalJson(measureExpression(marker, excludes, route.requiredSelectors));
    } catch {
      measure = null;
    }
    const errors = agent.errors();
    const requests = agent.networkRequests();
    const network = summarizeNetwork(requests);
    const screenshot = resolve(join(args.shots, `${route.name}.png`));
    const redactSelectors = [...(config.redact ?? []), ...(route.redact ?? [])];
    if (redactSelectors.length > 0) agent.redact(redactSelectors);
    agent.screenshot(screenshot);
    const redirected = !measure || measure.path !== path.split("?")[0];
    const blocking = engineConfig.touch ? (measure?.smallTargetsBlocking ?? []) : [];
    const passed =
      Boolean(measure) &&
      !redirected &&
      measure.marker === true &&
      measure.overflow <= 0 &&
      measure.imgNoAlt === 0 &&
      measure.unnamedControls === 0 &&
      (measure.missingRequiredSelectors ?? []).length === 0 &&
      String(measure.lang ?? "").length > 0 &&
      errors.length === 0 &&
      network.serverErrors === 0 &&
      network.networkErrors === 0 &&
      blocking.length === 0;
    results.push({
      name: route.name,
      path,
      marker,
      finalUrl: current,
      redirected,
      ...measure,
      errors,
      errorCount: errors.length,
      network: { ...network, apiRequests: apiRequestEvidence(requests, base, config.apiOrigins ?? []) },
      redacted: redactSelectors,
      touchBlocking: blocking,
      pass: passed,
      screenshot,
    });
    console.log(
      `${passed ? "PASS" : "FAIL"}  ${route.name}  redirected=${redirected} marker=${measure?.marker ?? "?"} missingRequired=${measure?.missingRequiredSelectors?.length ?? "?"} overflow=${measure?.overflow ?? "?"} unnamed=${measure?.unnamedControls ?? "?"} 5xx=${network.serverErrors} neterr=${network.networkErrors} errors=${errors.length}${engineConfig.touch ? ` small=${blocking.length}` : ""}`,
    );
  }
}

if (args.engine === "agent") await runAgent();
else await runCdp();

// Compare with a previous sweep so a release gate catches a route that used to
// pass, a new console error, a new overflow, or a new failed request.
const regressions = [];
if (args.baseline) {
  const baseline = JSON.parse(readFileSync(args.baseline, "utf8"));
  const old = new Map((baseline.routes ?? []).map((route) => [route.name, route]));
  const currentNames = new Set(results.map((route) => route.name));
  for (const route of results) {
    const previous = old.get(route.name);
    if (!previous) continue;
    const reasons = [];
    if (previous.pass && !route.pass) reasons.push("failed");
    if (String(route.errors ?? "").length > String(previous.errors ?? "").length) reasons.push("new console error");
    if (Number(previous.overflow ?? 0) <= 0 && Number(route.overflow ?? 0) > 0) reasons.push("new overflow");
    if (Number(route.unnamedControls ?? 0) > Number(previous.unnamedControls ?? 0)) reasons.push("new unnamed control");
    if (Number(route.network?.serverErrors ?? 0) > Number(previous.network?.serverErrors ?? 0)) reasons.push("new 5xx");
    if (Number(route.network?.networkErrors ?? 0) > Number(previous.network?.networkErrors ?? 0)) reasons.push("new network error");
    if (reasons.length > 0) regressions.push({ name: route.name, reasons, before: previous, after: route });
  }
  for (const name of old.keys()) {
    if (!currentNames.has(name)) regressions.push({ name, reasons: ["route removed"] });
  }
}

const failed = results.filter((row) => !row.pass);
const payload = {
  generatedAt: new Date().toISOString(),
  base,
  engine: args.engine,
  viewport: args.viewport,
  touch: engineConfig.touch,
  timezone: engineConfig.timezone || null,
  signedIn: args.signIn,
  baseline: args.baseline || null,
  totals: {
    routes: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    regressions: regressions.length,
  },
  routes: results,
  regressions: regressions.map((entry) => ({
    name: entry.name,
    reasons: entry.reasons,
    beforePass: entry.before?.pass ?? null,
    afterPass: entry.after?.pass ?? null,
  })),
};
writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2));
console.log(`\n${payload.totals.passed}/${payload.totals.routes} routes passed`);
if (regressions.length > 0) {
  for (const entry of regressions) console.log(`REGRESSION  ${entry.name}: ${entry.reasons.join(", ")}`);
}
console.log(`evidence: ${args.out}`);
if (failed.length > 0 || regressions.length > 0) process.exit(1);
