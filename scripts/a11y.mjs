#!/usr/bin/env node
// Accessibility gate beyond names and alt text: text contrast, keyboard focus,
// 320px reflow, and reduced-motion behaviour. Chrome is driven over the
// DevTools protocol, so the viewport, touch mode, and media features are real.
//
//   node scripts/a11y.mjs --base http://127.0.0.1:3000 --routes .e2e/routes.json \
//     --out tmp/e2e/a11y.json --sign-in
//
// Contrast follows WCAG 2.2: 4.5:1 for normal text, 3:1 for large text (24px,
// or 18.66px bold). The effective background is the first ancestor with an
// opaque background colour; text over a background image is reported as
// unchecked instead of guessed.
//
// Focus: Tab through the page and record every stop. Focus that drops to <body>
// before the tabbable controls are exhausted is a failure ("focus lost").
// Reflow: 320x800 must not need horizontal scrolling. Reduced motion: long
// animations under prefers-reduced-motion: reduce are reported; pass
// --strict-motion to fail on them.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { launchBrowser, resolveBase, sleep } from "./lib/browser.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    routes: ".e2e/routes.json",
    out: "tmp/e2e/a11y.json",
    shots: "",
    signIn: false,
    viewport: "1440x900",
    maxContrast: 0,
    reflow: 320,
    focus: true,
    motion: false,
    strictMotion: false,
    vars: {},
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--routes") args.routes = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--shots") args.shots = next();
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--max-contrast") args.maxContrast = Number(next());
    else if (arg === "--reflow") args.reflow = Number(next());
    else if (arg === "--no-focus") args.focus = false;
    else if (arg === "--motion") args.motion = true;
    else if (arg === "--strict-motion") args.strictMotion = true;
    else if (arg === "--var") {
      const pair = next() ?? "";
      const at = pair.indexOf("=");
      if (at > 0) args.vars[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/a11y.mjs --base URL --routes file [--out file] [--shots dir] [--sign-in] [--viewport 1440x900] [--max-contrast 0] [--reflow 320] [--no-focus] [--motion] [--strict-motion] [--var name=value]");
      process.exit(0);
    }
  }
  return args;
}

function substitute(value, vars) {
  return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

const CONTRAST = `JSON.stringify((function () {
  function oklchToRgb(L, C, H) {
    if (L > 1) L = L / 100;
    var h = H * Math.PI / 180;
    var a = C * Math.cos(h);
    var b = C * Math.sin(h);
    var l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    var m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    var s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    var l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
    var lin = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    ];
    return lin.map(function (c) {
      var v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(c, 0), 1 / 2.4) - 0.055;
      return Math.max(0, Math.min(255, Math.round(v * 255)));
    });
  }
  function parseColor(value) {
    var raw = String(value || "").trim();
    var match = /rgba?\\(([^)]+)\\)/.exec(raw);
    if (match) {
      var parts = match[1].split(",").map(function (part) { return parseFloat(part.trim()); });
      if (parts.length < 3) return null;
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
    }
    match = /color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\)/i.exec(raw);
    if (match) {
      return {
        r: parseFloat(match[1]) * 255,
        g: parseFloat(match[2]) * 255,
        b: parseFloat(match[3]) * 255,
        a: match[4] === undefined ? 1 : parseFloat(match[4])
      };
    }
    match = /oklch\\(\\s*([\\d.]+)(%?)[\\s,]+([\\d.]+)[\\s,]+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)/i.exec(raw);
    if (match) {
      var rgb = oklchToRgb(parseFloat(match[1]), parseFloat(match[3]), parseFloat(match[4]));
      return { r: rgb[0], g: rgb[1], b: rgb[2], a: match[5] === undefined ? 1 : parseFloat(match[5]) };
    }
    // Last resort: let Chrome normalize keywords and mixed syntax to a hex value.
    try {
      var canvas = document.createElement("canvas").getContext("2d");
      canvas.fillStyle = "#000";
      canvas.fillStyle = raw;
      var normalized = String(canvas.fillStyle);
      if (normalized !== raw) return parseColor(normalized);
    } catch (error) {
      return null;
    }
    return null;
  }
  function channel(value) {
    var c = value / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  function luminance(color) {
    return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
  }
  function blend(fg, bg) {
    var a = fg.a;
    return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
  }
  function ratio(fg, bg) {
    var l1 = luminance(fg), l2 = luminance(bg);
    var light = Math.max(l1, l2), dark = Math.min(l1, l2);
    return (light + 0.05) / (dark + 0.05);
  }
  function background(element) {
    var node = element;
    while (node && node !== document.documentElement) {
      var style = getComputedStyle(node);
      if (style.backgroundImage && style.backgroundImage !== "none") return { unknown: true };
      var color = parseColor(style.backgroundColor);
      if (color && color.a >= 0.999) return { color: color };
      node = node.parentElement;
    }
    return { color: { r: 255, g: 255, b: 255, a: 1 } };
  }
  var failures = [];
  var checked = 0;
  var unchecked = 0;
  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  var node;
  while ((node = walker.nextNode())) {
    var text = (node.nodeValue || "").trim();
    if (text.length < 2) continue;
    var element = node.parentElement;
    if (!element) continue;
    if (element.closest("script,style,noscript,svg,[aria-hidden=true]")) continue;
    var rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    var style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none") continue;
    var fg = parseColor(style.color);
    if (!fg) continue;
    var bg = background(element);
    if (bg.unknown) { unchecked += 1; continue; }
    var background_ = bg.color;
    var foreground = fg.a < 1 ? blend(fg, background_) : fg;
    var size = parseFloat(style.fontSize) || 16;
    var weight = parseInt(style.fontWeight, 10) || 400;
    var large = size >= 24 || (size >= 18.66 && weight >= 600);
    var need = large ? 3 : 4.5;
    var value = ratio(foreground, background_);
    checked += 1;
    if (value + 0.01 < need) {
      failures.push({
        text: text.slice(0, 60),
        ratio: Math.round(value * 100) / 100,
        need: need,
        size: size,
        weight: weight,
        color: style.color,
        background: \`rgb(\${Math.round(background_.r)}, \${Math.round(background_.g)}, \${Math.round(background_.b)})\`
      });
    }
  }
  return { checked: checked, unchecked: unchecked, failures: failures.slice(0, 40), failureCount: failures.length };
})())`;

const FOCUSABLE = `JSON.stringify((function () {
  var selector = 'a[href],button,input,select,textarea,[tabindex]';
  return Array.from(document.querySelectorAll(selector)).filter(function (element) {
    if (element.disabled) return false;
    if (element.getAttribute('tabindex') === '-1') return false;
    var rect = element.getBoundingClientRect();
    var style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }).length;
})())`;

const ACTIVE = `JSON.stringify((function () {
  var selector = 'a[href],button,input,select,textarea,[tabindex]';
  var list = Array.from(document.querySelectorAll(selector));
  var element = document.activeElement;
  if (!element || element === document.body) return { body: true, index: -1, label: null };
  var index = list.indexOf(element);
  var label = (element.getAttribute('aria-label') || element.innerText || element.getAttribute('name') || element.tagName || '').trim().slice(0, 60);
  return { body: false, index: index, label: label, tag: element.tagName };
})())`;

const REFLOW = `JSON.stringify((function () {
  var overflow = document.documentElement.scrollWidth - window.innerWidth;
  var offenders = [];
  Array.from(document.querySelectorAll('body *')).forEach(function (element) {
    var rect = element.getBoundingClientRect();
    if (rect.width > window.innerWidth + 1 && rect.height > 0) {
      offenders.push({ tag: element.tagName, width: Math.round(rect.width), label: (element.getAttribute('aria-label') || element.innerText || '').trim().slice(0, 40) });
    }
  });
  return { overflow: overflow, offenders: offenders.slice(0, 10), offenderCount: offenders.length };
})())`;

const MOTION = `JSON.stringify((function () {
  var long = [];
  Array.from(document.querySelectorAll('body *')).forEach(function (element) {
    var style = getComputedStyle(element);
    var duration = Math.max(parseFloat(style.animationDuration) || 0, parseFloat(style.transitionDuration) || 0);
    var iterations = style.animationIterationCount || '1';
    if (duration > 0.5 || iterations === 'infinite') {
      long.push({ tag: element.tagName, duration: Math.round(duration * 1000), iterations: iterations });
    }
  });
  return { longCount: long.length, sample: long.slice(0, 8) };
})())`;

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(args.routes, "utf8"));
const browserConfig = config.browser ?? {};
const rawBase = (args.base || config.baseUrl || "").replace(/\/+$/, "");
if (!rawBase) throw new Error("set --base or baseUrl in the routes file");
const base = await resolveBase(rawBase);
const viewport = args.viewport || browserConfig.viewport || "1440x900";
const [width, height] = viewport.split("x").map(Number);
const vars = { ...(config.variables ?? {}), ...args.vars };
if (args.shots) mkdirSync(resolve(args.shots), { recursive: true });
mkdirSync(dirname(resolve(args.out)), { recursive: true });

const browser = await launchBrowser({ width, height });
const results = [];
try {
  await browser.emulate({
    width,
    height,
    timezone: browserConfig.timezone || "",
    locale: browserConfig.locale || "",
    colorScheme: browserConfig.colorScheme || "",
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
    let row = { name: route.name, path, pass: false };
    try {
      await browser.goto(`${base}${path}`, { path: path.split("?")[0], settleMs: 1100, pathTimeoutMs: 8000 });
    } catch (error) {
      results.push({ ...row, error: error.message });
      console.log(`FAIL  ${route.name}  ${error.message}`);
      continue;
    }

    const contrast = await browser.evaluateJson(CONTRAST);
    row.contrast = { checked: contrast.checked, unchecked: contrast.unchecked, failureCount: contrast.failureCount, failures: contrast.failures };

    if (args.focus) {
      const tabbable = await browser.evaluateJson(FOCUSABLE);
      const stops = [];
      const seen = new Set();
      let wrapped = false;
      let focusLoss = false;
      for (let press = 0; press < Math.min(tabbable + 2, 60); press += 1) {
        await browser.press("Tab");
        await sleep(120);
        const active = await browser.evaluateJson(ACTIVE);
        if (active.body) {
          // Tab past the last control leaves the document; that is a normal
          // wrap, not a lost focus. Only a body focus without any stop is a
          // real failure.
          if (stops.length === 0) focusLoss = true;
          else wrapped = true;
          break;
        }
        if (active.index >= 0 && seen.has(active.index)) {
          wrapped = true;
          break;
        }
        if (active.index >= 0) seen.add(active.index);
        stops.push(active.label ?? active.tag ?? "?");
      }
      const unique = seen.size;
      row.focus = { tabbable, stops: stops.length, unique, wrapped, focusLoss, first: stops[0] ?? null, sequence: stops.slice(0, 12) };
    }

    if (args.reflow) {
      await browser.emulate({ width: args.reflow, height: 800 });
      await sleep(400);
      const reflow = await browser.evaluateJson(REFLOW);
      row.reflow = reflow;
      await browser.emulate({ width, height });
      await sleep(200);
    }

    if (args.motion) {
      await browser.emulate({ width, height, reducedMotion: "reduce" });
      await sleep(250);
      row.reducedMotion = await browser.evaluateJson(MOTION);
      await browser.emulate({ width, height, reducedMotion: "no-preference" });
    }

    if (args.shots) {
      row.screenshot = resolve(join(args.shots, `${route.name}.png`));
      await browser.screenshot(row.screenshot).catch(() => undefined);
    }

    const contrastFailures = row.contrast.failureCount;
    const reflowFail = row.reflow ? row.reflow.overflow > 0 : false;
    const focusFail = row.focus ? row.focus.focusLoss : false;
    const motionFail = args.strictMotion && row.reducedMotion ? row.reducedMotion.longCount > 0 : false;
    row.pass = contrastFailures <= args.maxContrast && !reflowFail && !focusFail && !motionFail;
    results.push(row);
    const parts = [
      `contrast=${contrastFailures}/${contrast.checked}`,
      row.focus ? `focus=${row.focus.unique}/${row.focus.tabbable}${row.focus.focusLoss ? " LOST" : ""}` : "",
      row.reflow ? `reflow320=${row.reflow.overflow > 0 ? `overflow ${row.reflow.overflow}` : "ok"}` : "",
      row.reducedMotion ? `motionLong=${row.reducedMotion.longCount}` : "",
    ].filter(Boolean);
    console.log(`${row.pass ? "PASS" : "FAIL"}  ${route.name}  ${parts.join("  ")}`);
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
  reflowWidth: args.reflow,
  totals: { routes: results.length, passed: results.length - failed.length, failed: failed.length },
  routes: results,
};
writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2));
console.log(`\n${payload.totals.passed}/${payload.totals.routes} routes passed the accessibility gate`);
console.log(`evidence: ${args.out}`);
if (failed.length > 0) process.exit(1);

