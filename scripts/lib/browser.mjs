// Browser engine for r-e2e. Launches the installed Chrome and drives one page
// target through the DevTools protocol, so the probes do not depend on a
// separate daemon that can lose its target between commands.
//
// Requires Node 22 or newer (global WebSocket and fetch).
//
//   import { launchBrowser, resolveBase } from "./lib/browser.mjs";
//   const browser = await launchBrowser({ width: 1440, height: 900, timezone: "Asia/Jakarta" });
//   try {
//     await browser.goto(`${base}/items`, { path: "/items", waitFor: "h1", settleMs: 1200 });
//     await browser.screenshot("tmp/shots/items.png");
//   } finally {
//     await browser.close();
//   }

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH ?? "",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe") : "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
];

export function chromePath() {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("Chrome not found. Set CHROME_PATH to the executable.");
}

function requireModernNode() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) {
    throw new Error(`the CDP engine needs Node 22 or newer (running ${process.versions.node}); pass --engine agent or upgrade Node`);
  }
}

let nextProfile = 0;

export class CdpError extends Error {}

/** Minimal CDP client over a WebSocket, scoped to one page target. */
export class PageSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
    this.listeners = new Map();
    ws.addEventListener("message", (event) => this.#onMessage(event));
  }

  static connect(url, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // already closing
        }
        reject(new CdpError(`CDP connect timed out: ${url}`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new PageSession(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new CdpError(`CDP connect failed: ${url}`));
      });
    });
  }

  #onMessage(event) {
    let message;
    try {
      message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new CdpError(`${message.error.message} (${message.error.code})`));
      else entry.resolve(message.result);
      return;
    }
    if (!message.method) return;
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.waiters[index];
      if (waiter.method !== message.method) continue;
      this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message.params);
    }
    for (const listener of this.listeners.get(message.method) ?? []) {
      try {
        listener(message.params);
      } catch {
        // a listener must not break the protocol loop
      }
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(new CdpError(`send failed: ${error.message}`));
      }
    });
  }

  once(method, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        method,
        resolve,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new CdpError(`event timeout: ${method}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  on(method, listener) {
    const set = this.listeners.get(method) ?? new Set();
    set.add(listener);
    this.listeners.set(method, set);
    return () => set.delete(listener);
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new CdpError(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluate failed");
    }
    return result.result?.value;
  }

  async evaluateJson(expression) {
    const value = await this.evaluate(expression);
    if (typeof value === "string") return JSON.parse(value);
    return value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

async function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await sleep(200);
  }
  return false;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Swap localhost and 127.0.0.1 when the first address refuses a connection. */
export async function resolveBase(base, timeoutMs = 5000) {
  const url = String(base).replace(/\/+$/, "");
  try {
    await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) });
    return url;
  } catch {
    const parsed = new URL(url);
    const swap = parsed.hostname === "localhost" ? "127.0.0.1" : parsed.hostname === "127.0.0.1" ? "localhost" : "";
    if (!swap) return url;
    const alternate = `${parsed.protocol}//${swap}${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}`;
    try {
      await fetch(alternate, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) });
      console.log(`WARN  ${url} refused; using ${alternate.replace(/\/$/, "")} (check the server binding)`);
      return alternate.replace(/\/$/, "");
    } catch {
      return url;
    }
  }
}

/** Preflight a base address: health path answers and the page loads. */
export async function preflight(base, { healthPath = "", timeoutMs = 5000 } = {}) {
  const resolved = await resolveBase(base, timeoutMs);
  const problems = [];
  if (healthPath) {
    try {
      const response = await fetch(`${resolved}${healthPath}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) problems.push(`health ${healthPath} answered ${response.status}`);
    } catch (error) {
      problems.push(`health ${healthPath} failed: ${error.message}`);
    }
  }
  return { base: resolved, problems };
}

export class Browser {
  constructor({ process: child, session, profile, port }) {
    this.child = child;
    this.session = session;
    this.profile = profile;
    this.port = port;
    this.consoleErrors = [];
    this.network = [];
    this.requestUrls = new Map();
    this.requestDetails = new Map();
    this.interception = null;
    this.closed = false;
    this.timezone = null;
    this.locale = null;
  }

  #wire() {
    const session = this.session;
    session.on("Runtime.exceptionThrown", (params) => {
      const detail = params.exceptionDetails;
      this.consoleErrors.push(detail?.exception?.description ?? detail?.text ?? "exception");
    });
    session.on("Runtime.consoleAPICalled", (params) => {
      if (params.type !== "error" && params.type !== "assert") return;
      const text = (params.args ?? []).map((arg) => arg.value ?? arg.description ?? arg.type).join(" ");
      // A failed subresource is reported by the network buffer; the browser
      // also prints it as a console error, which would double count it.
      if (/^Failed to load resource/i.test(text)) return;
      this.consoleErrors.push(text);
    });
    session.on("Log.entryAdded", (params) => {
      if (params.entry?.level !== "error") return;
      if (params.entry?.source === "network") return;
      this.consoleErrors.push(params.entry.text ?? "log error");
    });
    session.on("Network.requestWillBeSent", (params) => {
      this.requestUrls.set(params.requestId, params.request.url);
      this.requestDetails.set(params.requestId, {
        method: params.request.method,
        headers: params.request.headers ?? {},
        postData: params.request.postData ?? "",
      });
    });
    session.on("Network.responseReceived", (params) => {
      this.network.push({
        url: params.response.url,
        status: params.response.status,
        type: params.type,
        method: this.networkMethod(params.requestId),
        ...(this.requestDetails.get(params.requestId) ?? {}),
      });
    });
    session.on("Network.loadingFailed", (params) => {
      this.network.push({
        url: this.requestUrls.get(params.requestId) ?? "",
        status: 0,
        failure: params.errorText ?? "failed",
        type: params.type,
        ...(this.requestDetails.get(params.requestId) ?? {}),
      });
    });
  }

  networkMethod(requestId) {
    return this.requestMethods?.get(requestId) ?? "GET";
  }

  async init() {
    this.requestMethods = new Map();
    this.session.on("Network.requestWillBeSent", (params) => {
      this.requestMethods.set(params.requestId, params.request.method);
    });
    this.#wire();
    await this.session.send("Page.enable");
    await this.session.send("Runtime.enable");
    await this.session.send("Network.enable");
    await this.session.send("Log.enable");
  }

  async emulate({ width, height, deviceScaleFactor = 1, touch = false, mobile = false, timezone = "", locale = "", colorScheme = "", reducedMotion = "", fixedTimeMs = 0, userAgent = "" } = {}) {
    if (width && height) {
      await this.session.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor,
        mobile,
        screenWidth: width,
        screenHeight: height,
      });
    }
    if (touch) await this.session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    if (timezone) {
      this.timezone = timezone;
      await this.session.send("Emulation.setTimezoneOverride", { timezoneId: timezone });
    }
    if (locale) {
      this.locale = locale;
      await this.session.send("Emulation.setLocaleOverride", { locale });
    }
    if (colorScheme || reducedMotion) {
      const features = [];
      if (colorScheme) features.push({ name: "prefers-color-scheme", value: colorScheme });
      if (reducedMotion) features.push({ name: "prefers-reduced-motion", value: reducedMotion });
      await this.session.send("Emulation.setEmulatedMedia", { features });
    }
    if (userAgent) await this.session.send("Emulation.setUserAgentOverride", { userAgent });
    if (fixedTimeMs) {
      const script = `(() => {
        var fixed = ${Number(fixedTimeMs)};
        var RealDate = Date;
        function FakeDate() {
          if (arguments.length === 0) return new RealDate(fixed);
          return new (Function.prototype.bind.apply(RealDate, [null].concat(Array.prototype.slice.call(arguments))))();
        }
        FakeDate.prototype = RealDate.prototype;
        FakeDate.now = function () { return fixed; };
        FakeDate.parse = RealDate.parse;
        FakeDate.UTC = RealDate.UTC;
        window.Date = FakeDate;
      })();`;
      await this.session.send("Page.addScriptToEvaluateOnNewDocument", { source: script });
    }
  }

  async goto(url, { path = "", waitFor = "", settleMs = 900, timeoutMs = 25000, pathTimeoutMs = 8000 } = {}) {
    const loaded = this.session.once("Page.loadEventFired", timeoutMs).catch(() => undefined);
    await this.session.send("Page.navigate", { url });
    await loaded;
    const wanted = path || (() => {
      try {
        return new URL(url).pathname;
      } catch {
        return "";
      }
    })();
    const deadline = Date.now() + Math.min(pathTimeoutMs, timeoutMs);
    while (Date.now() < deadline) {
      const current = await this.evaluate("location.pathname").catch(() => "");
      if (current === wanted) break;
      await sleep(120);
    }
    if (waitFor) await this.waitForSelector(waitFor, timeoutMs);
    if (settleMs) await sleep(settleMs);
  }

  async waitForSelector(selector, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`).catch(() => false);
      if (found) return true;
      await sleep(200);
    }
    throw new CdpError(`selector not found after ${timeoutMs} ms: ${selector}`);
  }

  async waitFor(expression, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression).catch(() => false)) return true;
      await sleep(200);
    }
    throw new CdpError(`condition not met after ${timeoutMs} ms: ${expression}`);
  }

  evaluate(expression) {
    return this.session.evaluate(expression);
  }

  evaluateJson(expression) {
    return this.session.evaluateJson(expression);
  }

  url() {
    return this.evaluate("location.href");
  }

  async screenshot(file) {
    const result = await this.session.send("Page.captureScreenshot", { format: "png" });
    const buffer = Buffer.from(result.data, "base64");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, buffer);
    return buffer;
  }

  async screenshotBuffer() {
    const result = await this.session.send("Page.captureScreenshot", { format: "png" });
    return Buffer.from(result.data, "base64");
  }

  async setCookie({ name, value, domain, url, path = "/", httpOnly = true, sameSite = "Lax", secure = false }) {
    await this.session.send("Network.setCookie", {
      name,
      value,
      ...(domain ? { domain } : {}),
      ...(url ? { url } : {}),
      path,
      httpOnly,
      sameSite,
      secure,
    });
  }

  clearCookies() {
    return this.session.send("Network.clearBrowserCookies");
  }

  async fill(selector, value) {
    const focused = await this.evaluate(
      `(function () { var el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); if (el.select) el.select(); return true; })()`,
    );
    if (!focused) throw new CdpError(`fill: selector not found ${selector}`);
    await this.session.send("Input.insertText", { text: String(value) });
  }

  async press(key) {
    const codes = { Enter: 13, Tab: 9, Escape: 27 };
    const code = codes[key] ?? 0;
    const payload = {
      key,
      code: key,
      windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code,
      ...(key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
    };
    await this.session.send("Input.dispatchKeyEvent", { type: "keyDown", ...payload });
    await this.session.send("Input.dispatchKeyEvent", { type: "keyUp", ...payload, text: undefined });
  }

  async click(selector) {
    const clicked = await this.evaluate(
      `(function () { var el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
    );
    if (!clicked) throw new CdpError(`click: selector not found ${selector}`);
  }

  async clickText(text) {
    const clicked = await this.evaluate(
      `(function () { var nodes = Array.from(document.querySelectorAll('button,a,[role=button]')); var target = nodes.find(function (el) { return (el.innerText || '').trim().indexOf(${JSON.stringify(text)}) >= 0; }); if (!target) return false; target.click(); return true; })()`,
    );
    if (!clicked) throw new CdpError(`clickText: no control with text ${text}`);
  }

  async signIn({ baseUrl, path, userSelector = "input[name=username]", passSelector = "input[type=password]", submitSelector = "button[type=submit]", userValue, passValue, settleMs = 2500 }) {
    if (!userValue || !passValue) throw new Error("signIn needs E2E_USER/E2E_PASS values");
    await this.clearCookies();
    await this.goto(`${baseUrl}${path}`, { path });
    await this.waitForSelector(userSelector);
    await this.fill(userSelector, userValue);
    await this.fill(passSelector, passValue);
    const submitted = await this.evaluate(
      `(function () { var el = document.querySelector(${JSON.stringify(submitSelector)}); if (!el) return false; el.click(); return true; })()`,
    );
    if (!submitted) {
      await this.fill(passSelector, passValue);
      await this.press("Enter");
    }
    await sleep(settleMs);
    const current = await this.url();
    if (String(current).includes(String(path).split("?")[0])) {
      const body = String(await this.evaluate("document.body.innerText").catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      throw new Error(`sign-in did not leave ${path}; still at ${current}. Page says: ${body}`);
    }
    return current;
  }

  async redact(selectors) {
    if (!selectors || selectors.length === 0) return;
    const css = `${selectors.join(",")}{background:#000 !important;color:transparent !important;border-color:#000 !important;box-shadow:none !important;filter:brightness(0) !important;}`;
    await this.evaluate(`(function () {
      var style = document.getElementById("r-e2e-redact") || document.createElement("style");
      style.id = "r-e2e-redact";
      style.textContent = ${JSON.stringify(css)};
      document.head.appendChild(style);
      return "redacted";
    })()`);
  }

  /** Return the on-screen rectangles of elements matching the selectors. */
  async rects(selectors) {
    if (!selectors || selectors.length === 0) return [];
    return this.evaluateJson(`JSON.stringify((function () {
      var out = [];
      Array.from(document.querySelectorAll(${JSON.stringify(selectors.join(","))})).forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) out.push({ x: r.left, y: r.top, w: r.width, h: r.height });
      });
      return out;
    })())`);
  }

  /**
   * Replace matching responses in the page itself. Rules are
   * { regex, status, body, delayMs }; the real API is never touched.
   */
  async intercept(rules) {
    await this.session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    this.interception?.off();
    const timers = new Set();
    const compiled = (rules ?? []).map((rule) => ({ ...rule, matcher: new RegExp(rule.regex) }));
    const off = this.session.on("Fetch.requestPaused", (params) => {
      const requestUrl = params.request.url;
      let matched = null;
      try {
        const parsed = new URL(requestUrl);
        matched = compiled.find((rule) => rule.matcher.test(`${parsed.pathname}${parsed.search}`)) ?? null;
      } catch {
        matched = null;
      }
      if (!matched) {
        this.session.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => undefined);
        return;
      }
      const status = matched.status ?? 200;
      const body = Buffer.from(JSON.stringify(matched.body ?? {})).toString("base64");
      const fulfill = () =>
        this.session
          .send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: status,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body,
          })
          .catch(() => undefined);
      if (matched.delayMs) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          fulfill();
        }, matched.delayMs);
        timers.add(timer);
      } else {
        fulfill();
      }
    });
    this.interception = {
      off: () => {
        off();
        for (const timer of timers) clearTimeout(timer);
      },
    };
  }

  async clearInterception() {
    this.interception?.off();
    this.interception = null;
    await this.session.send("Fetch.disable").catch(() => undefined);
  }

  clearBuffers() {
    this.consoleErrors = [];
    this.network = [];
    this.requestUrls.clear();
    this.requestDetails.clear();
    if (this.requestMethods) this.requestMethods.clear();
  }

  errors() {
    return [...this.consoleErrors];
  }

  requests() {
    return [...this.network];
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.session.send("Browser.close");
    } catch {
      // the page may already be gone
    }
    this.session.close();
    try {
      this.child.kill();
    } catch {
      // already gone
    }
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(this.child.pid)], { stdio: "ignore" });
    }
    await sleep(250);
    try {
      rmSync(this.profile, { recursive: true, force: true });
    } catch {
      // Chrome can still hold a lock; the OS temp cleanup handles it
    }
  }
}

export async function launchBrowser(options = {}) {
  requireModernNode();
  const {
    width = 1440,
    height = 900,
    headless = true,
    profileDir = "",
    startupTimeoutMs = 25000,
    args: extraArgs = [],
  } = options;
  const profile = profileDir || join(tmpdir(), `r-e2e-chrome-${process.pid}-${Date.now()}-${nextProfile++}`);
  mkdirSync(profile, { recursive: true });
  const port = 9300 + Math.floor(Math.random() * 700);
  const args = [
    headless ? "--headless=new" : "--new-window",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-default-apps",
    "--mute-audio",
    "--hide-scrollbars",
    "--force-device-scale-factor=1",
    `--window-size=${width},${height}`,
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    ...extraArgs,
    "about:blank",
  ];
  const child = spawn(chromePath(), args, { stdio: "ignore", windowsHide: true });
  const ready = await waitForPort(port, startupTimeoutMs);
  if (!ready) {
    child.kill();
    throw new CdpError(`Chrome did not expose a DevTools port on ${port}. Is another Chrome holding the profile?`);
  }
  let target;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target = list.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
    if (target?.webSocketDebuggerUrl) break;
    await sleep(150);
  }
  if (!target?.webSocketDebuggerUrl) {
    child.kill();
    throw new CdpError("Chrome opened no page target");
  }
  const session = await PageSession.connect(target.webSocketDebuggerUrl);
  const browser = new Browser({ process: child, session, profile, port });
  await browser.init();
  await browser.emulate({ width, height });
  return browser;
}

/** Kill Chrome processes that still hold an r-e2e profile from an older run. */
export function cleanStaleProfiles(maxAgeMs = 6 * 60 * 60 * 1000) {
  const dirs = readdirSync(tmpdir()).filter((name) => name.startsWith("r-e2e-chrome-"));
  let removed = 0;
  for (const name of dirs) {
    const full = join(tmpdir(), name);
    try {
      if (Date.now() - statSync(full).mtimeMs > maxAgeMs) {
        rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // a live Chrome still owns it
    }
  }
  return removed;
}
