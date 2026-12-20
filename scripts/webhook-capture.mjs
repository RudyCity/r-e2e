#!/usr/bin/env node
// Capture outgoing webhooks. Point the application's webhook URL at the printed
// address, trigger the event, and inspect the captured request.
//
//   node scripts/webhook-capture.mjs --path /webhook --count 1 --timeout 30000 \
//     --out tmp/e2e/webhook.json
//
// The server listens on 127.0.0.1 and prints `LISTEN http://127.0.0.1:<port>`
// before it waits. A captured request is acknowledged with 200 and returned.
// Authorization and cookie headers are redacted in the output; signature headers
// are kept because verifying them is the point.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createServer } from "node:http";

function parseArgs(argv) {
  const args = { path: "/webhook", count: 1, timeout: 30000, out: "tmp/e2e/webhook.json", port: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--path") args.path = argv[++index];
    else if (arg === "--count") args.count = Number(argv[++index]);
    else if (arg === "--timeout") args.timeout = Number(argv[++index]);
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--port") args.port = Number(argv[++index]);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/webhook-capture.mjs [--path /webhook] [--count 1] [--timeout 30000] [--out file] [--port 0]");
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const captured = [];
const server = createServer((request, response) => {
  const chunks = [];
  let size = 0;
  request.on("data", (chunk) => {
    size += chunk.length;
    if (size <= 1024 * 1024) chunks.push(chunk);
  });
  request.on("end", () => {
    if (request.url?.split("?")[0] !== args.path) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const headers = { ...request.headers };
    for (const key of Object.keys(headers)) {
      if (/authorization|cookie|password|secret|token|api[-_]?key/i.test(key)) headers[key] = "[REDACTED]";
    }
    const rawCorrelationId = request.headers["x-e2e-correlation-id"];
    const correlationId = typeof rawCorrelationId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(rawCorrelationId)
      ? rawCorrelationId
      : null;
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = raw;
    try {
      body = JSON.parse(raw);
    } catch {
      // Keep the raw text when it is not JSON.
    }
    captured.push({ method: request.method, path: request.url, headers, correlationId, body, receivedAt: new Date().toISOString() });
    console.log(`CAPTURED ${request.method} ${request.url} (${captured.length}/${args.count})`);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));

    if (captured.length >= args.count) {
      mkdirSync(dirname(args.out), { recursive: true });
      writeFileSync(args.out, JSON.stringify({ generatedAt: new Date().toISOString(), captured }, null, 2));
      console.log(`evidence: ${args.out}`);
      server.close(() => process.exit(0));
    }
  });
});

server.listen(args.port, "127.0.0.1", () => {
  const address = server.address();
  console.log(`LISTEN http://127.0.0.1:${address.port}${args.path}`);
});

setTimeout(() => {
  console.error(`TIMEOUT after ${args.timeout} ms, captured ${captured.length}/${args.count}`);
  server.close(() => process.exit(1));
}, args.timeout);
