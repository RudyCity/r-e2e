#!/usr/bin/env node
// Display/UI defect audit. The route sweep proves the page renders and is
// reachable; this gate proves the screen is actually usable: no broken image,
// no failed asset, no clipped or covered control, no stuck loading state, no
// empty title or viewport tag, no page overflow, no mixed content, no crash
// text, and no console/page error.
//
//   node scripts/ui-audit.mjs --base http://127.0.0.1:3000 \
//     --routes .e2e/routes.json --out tmp/e2e/ui-audit.json --sign-in
//
// Config in the routes file (optional):
//   "uiAudit": {
//     "ignoreSelectors": [".carousel [aria-hidden=true]"],
//     "ignoreRequests": ["analytics\\.example\\.com"],
//     "loadingSelectors": ["[aria-busy=true]", ".skeleton"],
//     "errorText": ["Application error: a client-side exception has occurred"]
//   }
// Route-level ignoreSelectors/ignoreRequests/loadingSelectors extend the
// global lists. `ignoreRequests` entries are regular expressions tested
// against the full request URL.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { launchBrowser, resolveBase } from "./lib/browser.mjs";

const DEFAULT_LOADING_SELECTORS = ["[aria-busy=\"true\"]", "[data-e2e-loading=\"true\"]"];
const DEFAULT_ERROR_TEXT = [
  "Application error: a client-side exception has occurred",
  "Unhandled Runtime Error",
  "Internal Server Error",
];
const DEFAULT_IGNORE_REQUESTS = ["/favicon\\.ico$", "/\\.well-known/"];
const ASSET_TYPES = new Set(["Document", "Stylesheet", "Script", "Image", "Font", "Media", "Manifest"]);

function parseArgs(argv) {
  const args = {
    base: "",
    routes: ".e2e/routes.json",
    out: "tmp/e2e/ui-audit.json",
    signIn: false,
    viewport: "1440x900",
    timezone: "",
    locale: "",
    settleMs: 0,
    ignoreSelectors: [],
    ignoreRequests: [],
    vars: {},
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--routes") args.routes = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--timezone") args.timezone = next();
    else if (arg === "--locale") args.locale = next();
    else if (arg === "--settle-ms") args.settleMs = Number(next());
    else if (arg === "--ignore-selector") args.ignoreSelectors.push(next());
    else if (arg === "--ignore-request") args.ignoreRequests.push(next());
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/ui-audit.mjs --base URL [--routes file] [--out file] [--sign-in] [--viewport 1440x900] [--timezone Asia/Jakarta] [--locale id-ID] [--settle-ms 1200] [--ignore-selector css] [--ignore-request regex] [--var name=value]",
      );
      process.exit(0);
    }
  }
  return args;
}

function substitute(value, vars) {
  return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

const MEASURE = `JSON.stringify((function () {
  var ignoreSelectors = __IGNORE_SELECTORS__;
  var loadingSelectors = __LOADING_SELECTORS__;
  var errorTexts = __ERROR_TEXTS__;
  var issues = [];
  var push = function (kind, detail) { issues.push({ kind: kind, detail: String(detail).slice(0, 220) }); };
  var ignored = function (el) {
    return ignoreSelectors.some(function (selector) {
      try { return el.matches(selector) || el.closest(selector); } catch (error) { return false; }
    });
  };
  var visible = function (el) {
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    var style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || 1) > 0;
  };
  var describe = function (el) {
    var name = el.tagName.toLowerCase();
    if (el.id) name += "#" + el.id;
    else if (el.classList && el.classList.length) name += "." + Array.from(el.classList).slice(0, 2).join(".");
    return name;
  };

  if (!(document.title || "").trim()) push("missing-title", "document.title is empty");
  var viewportMeta = document.querySelector('meta[name="viewport"]');
  if (!viewportMeta || !(viewportMeta.getAttribute("content") || "").trim()) push("missing-viewport", "no viewport meta tag");
  var overflow = document.documentElement.scrollWidth - window.innerWidth;
  if (overflow > 1) push("overflow", "page overflows the viewport by " + overflow + "px");

  Array.from(document.querySelectorAll("img")).forEach(function (img) {
    if (ignored(img)) return;
    if (img.complete && img.naturalWidth === 0) push("broken-image", (img.getAttribute("src") || "(no src)") + " failed to load");
  });

  var clipped = 0;
  Array.from(document.querySelectorAll("body *")).some(function (el) {
    if (clipped >= 8) return true;
    if (ignored(el)) return false;
    var tag = el.tagName.toLowerCase();
    if (["script", "style", "noscript", "template", "svg", "option", "select", "input", "textarea", "br", "path"].indexOf(tag) >= 0) return false;
    if (el.closest("svg")) return false;
    if (!visible(el)) return false;
    var style = getComputedStyle(el);
    var clipX = style.overflowX === "hidden" || style.overflowX === "clip";
    var clipY = style.overflowY === "hidden" || style.overflowY === "clip";
    if (!clipX && !clipY) return false;
    if (!(el.textContent || "").trim()) return false;
    var lineClamp = style.webkitLineClamp || style.getPropertyValue("-webkit-line-clamp");
    if (clipY && !lineClamp && style.textOverflow !== "ellipsis" && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 3) {
      clipped += 1;
      push("clipped", describe(el) + " hides " + (el.scrollHeight - el.clientHeight) + "px of vertical content");
      return false;
    }
    if (clipX && style.textOverflow !== "ellipsis" && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 3) {
      clipped += 1;
      push("clipped", describe(el) + " hides " + (el.scrollWidth - el.clientWidth) + "px of horizontal content");
    }
    return false;
  });

  var covered = 0;
  Array.from(document.querySelectorAll('button, a[href], input, select, textarea, [role="button"]')).some(function (el) {
    if (covered >= 8) return true;
    if (ignored(el)) return false;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    if (el.tagName.toLowerCase() === "input" && el.type === "hidden") return false;
    if (!visible(el)) return false;
    el.scrollIntoView({ block: "center", inline: "center" });
    var rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;
    var cx = Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1);
    var cy = Math.min(Math.max(rect.top + rect.height / 2, 0), window.innerHeight - 1);
    var hit = document.elementFromPoint(cx, cy);
    if (!hit) return false;
    if (hit === el || el.contains(hit)) return false;
    var label = el.closest && el.closest("label");
    if (label && hit.closest && hit.closest("label") === label) return false;
    covered += 1;
    push("covered-control", describe(el) + " '" + ((el.getAttribute("aria-label") || el.innerText || el.value || "").trim().slice(0, 40)) + "' is covered by " + describe(hit));
    return false;
  });
  window.scrollTo(0, 0);

  if (loadingSelectors.length > 0) {
    try {
      Array.from(document.querySelectorAll(loadingSelectors.join(","))).forEach(function (el) {
        if (ignored(el) || !visible(el)) return;
        push("stuck-loading", describe(el) + " is still marked loading after settle: " + (el.innerText || "").trim().slice(0, 60));
      });
    } catch (error) {
      push("stuck-loading", "invalid loading selectors: " + error.message);
    }
  }

  var bodyText = document.body ? document.body.innerText || "" : "";
  errorTexts.forEach(function (phrase) {
    if (phrase && bodyText.indexOf(phrase) >= 0) push("error-text", "page shows error text: " + phrase);
  });

  if (location.protocol === "https:") {
    Array.from(document.querySelectorAll("script[src], link[href], img[src], iframe[src], video[src], audio[src], source[src]")).forEach(function (el) {
      var url = el.getAttribute("src") || el.getAttribute("href") || "";
      if (/^http:\\/\\//i.test(url) && !ignored(el)) push("mixed-content", describe(el) + " loads " + url.slice(0, 140));
    });
  }

  return { path: location.pathname, href: location.href, issues: issues };
})())`;

function measureExpression(ignoreSelectors, loadingSelectors, errorTexts) {
  return MEASURE.replace("__IGNORE_SELECTORS__", JSON.stringify(ignoreSelectors))
    .replace("__LOADING_SELECTORS__", JSON.stringify(loadingSelectors))
    .replace("__ERROR_TEXTS__", JSON.stringify(errorTexts));
}

function compileRegexes(patterns) {
  const compiled = [];
  for (const pattern of patterns) {
    try {
      compiled.push(new RegExp(pattern));
    } catch {
      console.log(`WARN  invalid ignoreRequests pattern: ${pattern}`);
    }
  }
  return compiled;
}

function networkIssues(requests, ignoreRegexes) {
  const issues = [];
  for (const request of requests) {
    const url = String(request.url ?? "");
    if (!url) continue;
    if (ignoreRegexes.some((regex) => regex.test(url))) continue;
    const status = Number(request.status ?? 0);
    const type = String(request.type ?? "");
    const failure = String(request.failure ?? "");
    if (status === 0) {
      if (/ERR_ABORTED/i.test(failure)) continue;
      issues.push({ kind: "network-error", detail: `${type || "request"} ${url} failed: ${failure || "network error"}` });
      continue;
    }
    if (status >= 500) {
      issues.push({ kind: "server-error", detail: `${type || "request"} ${url} answered ${status}` });
      continue;
    }
    if (status >= 400 && (ASSET_TYPES.has(type) || type === "")) {
      issues.push({ kind: "asset-error", detail: `${type || "request"} ${url} answered ${status}` });
    }
  }
  return issues;
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.routes, "utf8"));
const browserConfig = config.browser ?? {};
const uiConfig = config.uiAudit ?? {};
const rawBase = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!rawBase) throw new Error("set --base or baseUrl in the routes file");
const base = await resolveBase(rawBase);
const vars = { ...(config.variables ?? {}), ...args.vars };
const [width, height] = args.viewport.split("x").map(Number);

const globalIgnoreSelectors = [...(uiConfig.ignoreSelectors ?? []), ...args.ignoreSelectors];
const globalLoadingSelectors = [...new Set([...(uiConfig.loadingSelectors ?? []), ...DEFAULT_LOADING_SELECTORS])];
const errorTexts = [...new Set([...DEFAULT_ERROR_TEXT, ...(uiConfig.errorText ?? [])])];

mkdirSync(dirname(resolve(args.out)), { recursive: true });
const browser = await launchBrowser({ width, height });
const results = [];
try {
  await browser.emulate({
    width,
    height,
    timezone: args.timezone || browserConfig.timezone || "",
    locale: args.locale || browserConfig.locale || "",
    colorScheme: browserConfig.colorScheme || "",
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
  } else {
    await browser.clearCookies();
  }

  for (const route of config.routes ?? []) {
    const path = substitute(route.path, vars);
    const target = `${base}${path}`;
    const settleMs = Number(route.settleMs ?? uiConfig.settleMs ?? (args.settleMs || undefined) ?? config.settleMs ?? browserConfig.settleMs ?? 1200);
    const ignoreSelectors = [...globalIgnoreSelectors, ...(route.ignoreSelectors ?? [])];
    const loadingSelectors = [...new Set([...globalLoadingSelectors, ...(route.loadingSelectors ?? [])])];
    const ignoreRequests = compileRegexes([...DEFAULT_IGNORE_REQUESTS, ...(uiConfig.ignoreRequests ?? []), ...(route.ignoreRequests ?? [])]);
    browser.clearBuffers();
    let measured = null;
    let routeError = "";
    try {
      await browser.goto(target, { path: path.split("?")[0], settleMs });
      measured = await browser.evaluateJson(measureExpression(ignoreSelectors, loadingSelectors, [...errorTexts, ...(route.errorText ?? [])]));
    } catch (error) {
      routeError = error.message;
    }
    const issues = [
      ...(measured?.issues ?? []),
      ...networkIssues(browser.requests(), ignoreRequests),
      ...browser.errors().map((detail) => ({ kind: "page-error", detail: String(detail).slice(0, 220) })),
    ];
    if (routeError) issues.unshift({ kind: "navigation-error", detail: routeError });
    const redirect = measured && measured.path !== path.split("?")[0];
    if (redirect) issues.push({ kind: "unexpected-path", detail: `landed at ${measured.path}, expected ${path.split("?")[0]}` });
    const pass = issues.length === 0 && Boolean(measured);
    const kinds = [...new Set(issues.map((issue) => issue.kind))];
    results.push({
      name: route.name,
      path,
      finalUrl: await browser.url().catch(() => ""),
      issues,
      issuesByKind: Object.fromEntries(kinds.map((kind) => [kind, issues.filter((issue) => issue.kind === kind).length])),
      issueCount: issues.length,
      pass,
    });
    console.log(`${pass ? "PASS" : "FAIL"}  ${route.name}  issues=${issues.length}${kinds.length ? `  [${kinds.join(", ")}]` : ""}`);
    if (!pass) {
      for (const issue of issues.slice(0, 8)) console.log(`      ${issue.kind}: ${issue.detail}`);
    }
  }
} finally {
  await browser.close();
}

const failed = results.filter((row) => !row.pass);
const payload = {
  generatedAt: new Date().toISOString(),
  base,
  viewport: args.viewport,
  signedIn: args.signIn,
  totals: { routes: results.length, passed: results.length - failed.length, failed: failed.length, issues: results.reduce((sum, row) => sum + row.issueCount, 0) },
  routes: results,
};
writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2));
console.log(`\n${payload.totals.passed}/${payload.totals.routes} routes passed, ${payload.totals.issues} display issue(s)`);
console.log(`evidence: ${args.out}`);
if (failed.length > 0) process.exit(1);
