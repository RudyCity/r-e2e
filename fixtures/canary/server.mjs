// Canary app: a tiny server with known, deliberate defects. The gate checks in
// check.mjs prove that each r-e2e gate fails on the defect it is meant to catch.

import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Canary</title>
<style>
  body { margin: 0; font-family: sans-serif; background: #ffffff; }
  .low { color: #b0b0b0; background: #ffffff; font-size: 14px; }
  .wide { width: 620px; height: 40px; background: #eeeeee; }
  header { display: flex; gap: 8px; padding: 8px; }
  .clip { width: 120px; height: 18px; line-height: 18px; white-space: nowrap; text-overflow: clip; overflow: hidden; }
</style></head>
<body>
  <h1>Canary app</h1>
  <p class="low">This sentence is below the 4.5:1 contrast ratio on purpose.</p>
  <header><button aria-label=""><svg width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6"></circle></svg></button></header>
  <p class="clip">This sentence is deliberately clipped to prove the display audit catches hidden content.</p>
  <div aria-busy="true" class="loading">Still loading</div>
  <img src="/missing-canary-image.png">
  <div class="wide">This block is wider than a 320px viewport.</div>
</body></html>`;

export function startCanary(port = 0) {
  const server = createServer((request, response) => {
    const send = (status, body, type = "application/json") => {
      response.writeHead(status, { "content-type": type });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (request.url === "/api/items") return send(200, { items: [{ id: 1, name: "one" }, { id: 2, name: "two" }] });
    if (request.url === "/api/leak") {
      // A joined voter/candidate pair: a privacy probe must refuse this shape.
      return send(200, { voter: { id: 7, name: "Canary Voter" }, candidate: { id: 3, name: "Canary Candidate" } });
    }
    if (request.url === "/secure" || request.url === "/bad-cookie") {
      response.writeHead(200, {
        "content-type": "application/json",
        "content-security-policy": "default-src 'self'",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "permissions-policy": "camera=(), microphone=()",
        "set-cookie": request.url === "/secure" ? "sid=abc; Path=/; HttpOnly; SameSite=Lax" : "bare=abc; Path=/",
      });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (request.url === "/api/health") return send(200, { ok: true });
    if (request.url === "/" || request.url === "/page") return send(200, page, "text/html");
    return send(404, { error: "not found" });
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { port } = await startCanary(Number(process.env.CANARY_PORT ?? 0));
  console.log(`canary on http://127.0.0.1:${port}`);
}
