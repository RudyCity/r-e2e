#!/usr/bin/env node
// Crawl same-origin links from a start page and build a routes file for the
// sweep. Useful when a new screen is added and the hand-written list misses it.
// Chrome is launched and driven over the DevTools protocol.
//
//   node scripts/crawl.mjs --base http://127.0.0.1:3000 --start /dashboard \
//     --depth 2 --max 50 --out .e2e/routes-crawl.json --sign-in \
//     --login-config .e2e/routes.json
//
// Destructive links (logout, delete, remove) are skipped. The output is a
// starting point, not an authorization declaration: review the auth field.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { launchBrowser, resolveBase } from "./lib/browser.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    start: "/",
    depth: 2,
    max: 50,
    out: ".e2e/routes-crawl.json",
    signIn: false,
    loginConfig: "",
    viewport: "1440x900",
    timeout: 60000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--base") args.base = next();
    else if (arg === "--start") args.start = next();
    else if (arg === "--depth") args.depth = Number(next());
    else if (arg === "--max") args.max = Number(next());
    else if (arg === "--out") args.out = next();
    else if (arg === "--login-config") args.loginConfig = next();
    else if (arg === "--viewport") args.viewport = next();
    else if (arg === "--timeout") args.timeout = Number(next());
    else if (arg === "--sign-in") args.signIn = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/crawl.mjs --base URL [--start /] [--depth 2] [--max 50] [--out file] [--sign-in --login-config routes.json]");
      process.exit(0);
    }
  }
  if (!args.base) throw new Error("--base is required");
  return args;
}

const SKIP = /(logout|signout|log-out|keluar|delete|hapus|remove|destroy|create|baru|ubah|edit)/i;

function normalize(base, href) {
  try {
    const url = new URL(href, base);
    if (url.origin !== new URL(base).origin) return null;
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

function nameFor(path, used) {
  const slug = path.replace(/^\//, "").replace(/[/?=&]+/g, "-").replace(/^-|-$/g, "") || "root";
  let name = slug;
  let index = 2;
  while (used.has(name)) name = `${slug}-${index++}`;
  used.add(name);
  return name;
}

const args = parseArgs(process.argv.slice(2));
const base = await resolveBase(args.base.replace(/\/+$/, ""));
const config = args.loginConfig ? JSON.parse(readFileSync(args.loginConfig, "utf8")) : {};
const browserConfig = config.browser ?? {};
const viewport = args.viewport || browserConfig.viewport || "1440x900";
const [width, height] = viewport.split("x").map(Number);

const browser = await launchBrowser({ width, height });
const seen = new Set();
const queue = [{ path: args.start, depth: 0 }];
const pages = [];
const usedNames = new Set();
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

  while (queue.length > 0 && pages.length < args.max) {
    const item = queue.shift();
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    if (SKIP.test(item.path)) continue;

    let measure = null;
    try {
      await browser.goto(`${base}${item.path}`, { path: item.path.split("?")[0], settleMs: 250, pathTimeoutMs: 5000 });
      measure = await browser.evaluateJson(`JSON.stringify({
        path: location.pathname + location.search,
        h1: (document.querySelector("h1") || {}).innerText || null,
        links: Array.from(document.querySelectorAll("a[href]")).map(function (a) { return a.getAttribute("href") }).filter(Boolean)
      })`);
    } catch {
      measure = null;
    }
    if (!measure) continue;

    const loginPath = (config.login?.path ?? "/login").split("?")[0];
    const redirected = measure.path.startsWith(loginPath);
    pages.push({ path: measure.path.split("?")[0], h1: measure.h1, redirected });
    console.log(`${pages.length}. ${measure.path}  ${measure.h1 ?? "(no h1)"}${redirected ? "  [login]" : ""}`);

    if (item.depth >= args.depth) continue;
    for (const href of measure.links) {
      const next = normalize(`${base}${measure.path}`, href);
      if (!next || seen.has(next) || SKIP.test(next)) continue;
      queue.push({ path: next.split("?")[0], depth: item.depth + 1 });
    }
  }
} finally {
  await browser.close();
}

const routes = pages
  .filter((page) => !page.redirected)
  .map((page) => ({ name: nameFor(page.path, usedNames), path: page.path, auth: true, marker: "h1" }));
const payload = { baseUrl: base, generatedAt: new Date().toISOString(), engine: "cdp", routes };
mkdirSync(dirname(resolve(args.out)), { recursive: true });
writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2));
console.log(`\n${routes.length} routes -> ${args.out}`);
