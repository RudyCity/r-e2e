#!/usr/bin/env node
// Capture outgoing email with a minimal local SMTP sink.
//
//   node scripts/smtp-capture.mjs --port 2525 --count 1 --timeout 30000 \
//     --out tmp/e2e/mail.json --dir tmp/e2e/mail
//
// Point the application's SMTP host at 127.0.0.1 and the printed port, send the
// message, and inspect the captured envelope and raw message. Each message is
// also written as a .eml file when --dir is set.
//
// This is a test sink, not a mail server. It does not relay, authenticate, or
// support TLS.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer } from "node:net";

function parseArgs(argv) {
  const args = { port: 2525, count: 1, timeout: 30000, out: "tmp/e2e/mail.json", dir: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--port") args.port = Number(argv[++index]);
    else if (arg === "--count") args.count = Number(argv[++index]);
    else if (arg === "--timeout") args.timeout = Number(argv[++index]);
    else if (arg === "--out") args.out = argv[++index];
    else if (arg === "--dir") args.dir = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/smtp-capture.mjs [--port 2525] [--count 1] [--timeout 30000] [--out file] [--dir dir]");
      process.exit(0);
    }
  }
  return args;
}

function parseMessage(raw) {
  const split = raw.indexOf("\r\n\r\n") >= 0 ? raw.indexOf("\r\n\r\n") : raw.indexOf("\n\n");
  const head = split >= 0 ? raw.slice(0, split) : raw;
  const body = split >= 0 ? raw.slice(split + (raw.indexOf("\r\n\r\n") >= 0 ? 4 : 2)) : "";
  const headers = {};
  for (const line of head.split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return { headers, body };
}

const args = parseArgs(process.argv.slice(2));
const messages = [];
let finished = false;

function finish(code) {
  if (finished) return;
  finished = true;
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify({ generatedAt: new Date().toISOString(), messages }, null, 2));
  if (args.dir) {
    mkdirSync(args.dir, { recursive: true });
    messages.forEach((message, index) => writeFileSync(join(args.dir, `message-${index + 1}.eml`), message.raw));
  }
  console.log(`evidence: ${args.out}`);
  server.close(() => process.exit(code));
}

const server = createServer((socket) => {
  let buffer = "";
  let inData = false;
  let data = "";
  let from = "";
  const recipients = [];
  socket.setEncoding("utf8");
  socket.write("220 localhost r-e2e smtp capture\r\n");

  socket.on("data", (chunk) => {
    buffer += chunk;
    while (buffer.length > 0) {
      if (inData) {
        const end = buffer.indexOf("\r\n.\r\n") >= 0 ? buffer.indexOf("\r\n.\r\n") : buffer.indexOf("\n.\n");
        if (end < 0) break;
        data += buffer.slice(0, end);
        buffer = buffer.slice(end + (buffer.indexOf("\r\n.\r\n") >= 0 ? 5 : 3));
        inData = false;
        messages.push({ from, to: [...recipients], receivedAt: new Date().toISOString(), raw: data, ...parseMessage(data) });
        console.log(`CAPTURED mail ${messages.length}/${args.count} from=${from} to=${recipients.join(",")}`);
        data = "";
        socket.write("250 2.0.0 queued\r\n");
        if (messages.length >= args.count) finish(0);
        continue;
      }

      const newline = buffer.indexOf("\r\n") >= 0 ? buffer.indexOf("\r\n") : buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + (buffer.indexOf("\r\n") >= 0 ? 2 : 1));
      const command = line.split(/\s+/)[0]?.toUpperCase() ?? "";
      if (command === "EHLO" || command === "HELO") {
        socket.write(`250-localhost\r\n250 8BITMIME\r\n`);
      } else if (command === "MAIL") {
        const match = line.match(/FROM:\s*<([^>]*)>/i);
        from = match?.[1] ?? "";
        socket.write("250 2.1.0 sender ok\r\n");
      } else if (command === "RCPT") {
        const match = line.match(/TO:\s*<([^>]*)>/i);
        if (match?.[1]) recipients.push(match[1]);
        socket.write("250 2.1.5 recipient ok\r\n");
      } else if (command === "DATA") {
        inData = true;
        socket.write("354 end with <CRLF>.<CRLF>\r\n");
      } else if (command === "AUTH") {
        socket.write("235 2.7.0 authentication accepted\r\n");
      } else if (command === "RSET" || command === "NOOP") {
        socket.write("250 2.0.0 ok\r\n");
      } else if (command === "QUIT") {
        socket.write("221 2.0.0 bye\r\n");
        socket.end();
      } else {
        socket.write("250 2.0.0 ok\r\n");
      }
    }
  });
  socket.on("error", () => undefined);
});

server.listen(args.port, "127.0.0.1", () => {
  const address = server.address();
  console.log(`LISTEN smtp://127.0.0.1:${address.port}`);
});

setTimeout(() => {
  console.error(`TIMEOUT after ${args.timeout} ms, captured ${messages.length}/${args.count}`);
  finish(1);
}, args.timeout);
