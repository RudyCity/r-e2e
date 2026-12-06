#!/usr/bin/env node
// Child process used by state-audit.mjs. A separate process is required because
// the audit blocks the event loop while agent-browser navigates; a proxy in the
// same process would accept the connection but never answer it.
//
//   node scripts/proxy-server.mjs --target http://localhost:3000
//   -> READY http://127.0.0.1:<port>

import { startMockProxy } from "./lib/mock-proxy.mjs";

function parseArgs(argv) {
  const args = { target: "", port: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--target") args.target = argv[++index];
    else if (arg === "--port") args.port = Number(argv[++index]);
  }
  if (!args.target) throw new Error("--target is required");
  return args;
}

const args = parseArgs(process.argv.slice(2));
const proxy = await startMockProxy({
  targetUrl: args.target,
  rules: [],
  adminPath: "/__r-e2e/rules",
  port: args.port,
});
console.log(`READY ${proxy.url}`);

async function shutdown() {
  await proxy.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
