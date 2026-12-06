// Shared agent-browser wrapper: process resolution, navigation, evaluation,
// sign-in, network log, screenshots, and errors. Runs on Node 20+.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

function resolveBin(bin) {
  if (process.platform !== "win32") return { command: bin, shell: false };
  if (bin.toLowerCase().endsWith(".exe")) return { command: bin, shell: false };
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const candidates = [];
  for (const dir of (process.env.PATH ?? "").split(";").filter(Boolean)) {
    candidates.push(`${dir}\\${bin}.exe`);
    candidates.push(`${dir}\\node_modules\\${bin}\\bin\\${bin}-win32-${arch}.exe`);
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { command: candidate, shell: false };
  }
  return { command: bin, shell: true };
}

export function createAgent({ bin = "agent-browser", timeout = 60000 } = {}) {
  const resolved = resolveBin(bin);

  function run(args, callTimeout = timeout) {
    const result = spawnSync(resolved.command, args, {
      encoding: "utf8",
      timeout: callTimeout,
      maxBuffer: 16 * 1024 * 1024,
      shell: resolved.shell,
    });
    if (result.error) throw new Error(`${bin} failed: ${result.error.message}`);
    return { status: result.status, out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim() };
  }

  function must(args, callTimeout = timeout) {
    const result = run(args, callTimeout);
    if (result.status !== 0) {
      throw new Error(`${bin} ${args.join(" ")} exited ${result.status}: ${result.err || result.out}`);
    }
    return result.out;
  }

  function prime() {
    spawnSync(resolved.command, ["open", "about:blank"], {
      stdio: "ignore",
      timeout,
      shell: resolved.shell,
    });
  }

  async function sleep(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  function url() {
    const out = run(["get", "url"]).out;
    const match = out.match(/https?:\/\/[^\s]+/);
    if (match) return match[0];
    return (out.split(/\r?\n/).filter(Boolean).at(-1) ?? "").trim();
  }

  function setViewport(width, height) {
    must(["set", "viewport", String(width), String(height)]);
  }

  function open(target) {
    must(["open", target]);
  }

  function evalJson(expression) {
    const encoded = Buffer.from(expression, "utf8").toString("base64");
    const raw = must(["eval", "-b", encoded]);
    let text = raw.trim();
    if (text.startsWith('"')) text = JSON.parse(text);
    return JSON.parse(text);
  }

  function evalJs(expression) {
    const encoded = Buffer.from(expression, "utf8").toString("base64");
    return must(["eval", "-b", encoded]);
  }

  /** Cover personal data before a screenshot. The page is not modified on disk. */
  function redact(selectors) {
    if (!selectors || selectors.length === 0) return;
    const css = `${selectors.join(",")}{background:#000 !important;color:transparent !important;border-color:#000 !important;box-shadow:none !important;filter:brightness(0) !important;}`;
    const expression = `(function () {
      var style = document.createElement("style");
      style.id = "r-e2e-redact";
      style.textContent = ${JSON.stringify(css)};
      document.head.appendChild(style);
      return "redacted";
    })()`;
    evalJs(expression);
  }

  function diffScreenshot({ baseline, output, threshold = 0.1, full = false }) {
    const args = ["diff", "screenshot", "--baseline", baseline];
    if (output) args.push("--output", output);
    if (threshold !== undefined) args.push("--threshold", String(threshold));
    if (full) args.push("--full");
    const result = run(args);
    const raw = `${result.out}\n${result.err}`.trim();
    const match = raw.match(/([0-9]+(?:\.[0-9]+)?)\s*%/);
    return {
      match: /Images match/i.test(raw),
      percent: match ? Number(match[1]) : null,
      raw,
    };
  }

  function errors() {
    return run(["errors", "--clear"]).out;
  }

  function screenshot(path) {
    run(["screenshot", path]);
  }

  function cookiesClear() {
    must(["cookies", "clear"]);
  }

  async function waitForSelector(selector, waitMs = 20000) {
    const probe = `JSON.stringify(Boolean(document.querySelector(${JSON.stringify(selector)})))`;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (evalJson(probe) === true) return;
      await sleep(250);
    }
    throw new Error(`selector not found after ${waitMs} ms: ${selector}`);
  }

  async function signIn({ baseUrl, path, userSelector, passSelector, userValue, passValue, settleMs = 2500 }) {
    if (!userValue || !passValue) throw new Error("signIn needs a user and a pass");
    cookiesClear();
    open(`${baseUrl}${path}`);
    run(["wait", "--load", "networkidle"]);
    await sleep(300);
    await waitForSelector(userSelector);
    must(["click", userSelector]);
    must(["keyboard", "type", userValue]);
    must(["click", passSelector]);
    must(["keyboard", "type", passValue]);
    must(["press", "Enter"]);
    await sleep(settleMs);
    const landed = url();
    if (landed.includes(path.split("?")[0])) {
      throw new Error(`sign-in did not leave ${path}; still at ${landed}`);
    }
    return landed;
  }

  function networkClear() {
    run(["network", "requests", "--clear"]);
  }

  function networkRoute(pattern, { body, abort = false } = {}) {
    const args = ["network", "route", pattern];
    if (abort) args.push("--abort");
    else if (body !== undefined) args.push("--body", JSON.stringify(body));
    must(args);
  }

  function networkUnroute() {
    run(["network", "unroute"]);
  }

  function networkRequests() {
    const out = run(["network", "requests", "--json"]).out;
    if (!out) return [];
    try {
      const parsed = JSON.parse(out);
      if (Array.isArray(parsed)) return parsed;
      return parsed.data?.requests ?? parsed.requests ?? parsed.entries ?? [];
    } catch {
      return [];
    }
  }

  return {
    run,
    must,
    prime,
    sleep,
    url,
    setViewport,
    open,
    evalJson,
    evalJs,
    redact,
    diffScreenshot,
    errors,
    screenshot,
    cookiesClear,
    waitForSelector,
    signIn,
    networkClear,
    networkRoute,
    networkUnroute,
    networkRequests,
  };
}
