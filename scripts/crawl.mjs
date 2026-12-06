#!/usr/bin/env node
// Crawl same-origin links from a start page and build a routes file for the
// sweep. Useful when a new screen is added and the hand-written list misses it.
//
//   node scripts/crawl.mjs --base http://127.0.0.1:3000 --start /dashboard \
//     --depth 2 --max 50 --out .e2e/routes-crawl.json --sign-in \
//     --login-config .e2e/routes.json
//
// Destructive links (logout, delete, remove) are skipped. The output is a
// starting point, not an authorization declaration: review the auth field.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createAgent } from "./lib/agent.mjs";

function parseArgs(argv) {
  const args = {
    base: "",
    start: "/",
    depth: 2,
    max: 50,
    out: ".e2e/routes-crawl.json",
    signIn: false,
    loginConfig: "",
    bin: "agent-browser",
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
    else if (arg === "--bin") args.bin = next();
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
const base = args.base.replace(/\/+$/, "");
const agent = createAgent({ bin: args.bin, timeout: args.timeout });
agent.prime();

if (args.signIn) {
  const config = args.loginConfig ? JSON.parse(readFileSync(args.loginConfig, "utf8")) : {};
  await agent.signIn({
    baseUrl: base,
    path: config.login?.path ?? "/login",
    userSelector: config.login?.user ?? "input[name=username]",
    passSelector: config.login?.pass ?? "input[type=password]",
    userValue: process.env.E2E_USER,
    passValue: process.env.E2E_PASS,
    settleMs: Number(config.login?.settleMs ?? 2500),
  });
}

const seen = new Set();
const queue = [{ path: args.start, depth: 0 }];
const pages = [];
const usedNames = new Set();

while (queue.length > 0 && pages.length < args.max) {
  const item = queue.shift();
  if (seen.has(item.path)) continue;
  seen.add(item.path);
  if (SKIP.test(item.path)) continue;

  agent.open(`${base}${item.path}`);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await agent.sleep(250);
    if (agent.url().split("?")[0] === `${base}${item.path}`.split("?")[0]) break;
  }
  agent.run(["wait", "--load", "networkidle"]);
  await agent.sleep(150);

  let measure = null;
  try {
    measure = agent.evalJson(`JSON.stringify({
      path: location.pathname + location.search,
      h1: (document.querySelector("h1") || {}).innerText || null,
      links: Array.from(document.querySelectorAll("a[href]")).map(function (a) { return a.getAttribute("href") }).filter(Boolean)
    })`);
  } catch {
    measure = null;
  }
  if (!measure) continue;

  const redirected = measure.path.startsWith("/masuk") || measure.path.startsWith("/login");
  pages.push({ path: measure.path.split("?")[0], h1: measure.h1, redirected });
  console.log(`${pages.length}. ${measure.path}  ${measure.h1 ?? "(no h1)"}${redirected ? "  [login]" : ""}`);

  if (item.depth >= args.depth) continue;
  for (const href of measure.links) {
    const next = normalize(`${base}${measure.path}`, href);
    if (!next || seen.has(next) || SKIP.test(next)) continue;
    queue.push({ path: next.split("?")[0], depth: item.depth + 1 });
  }
}

const routes = pages
  .filter((page) => !page.redirected)
  .map((page) => ({ name: nameFor(page.path, usedNames), path: page.path, auth: true, marker: "h1" }));
const payload = { baseUrl: base, generatedAt: new Date().toISOString(), routes };
mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(payload, null, 2));
console.log(`\n${routes.length} routes -> ${args.out}`);
