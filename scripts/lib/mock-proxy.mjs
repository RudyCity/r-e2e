// A tiny HTTP proxy for state audits. It forwards the app to the real target
// and replaces matching API responses with an empty, slow, or failing answer.

import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";

function matches(rule, url) {
  if (rule.regex) {
    try {
      return new RegExp(rule.regex).test(url);
    } catch {
      return false;
    }
  }
  const path = String(rule.path ?? "");
  return path !== "" && url.split("?")[0].startsWith(path);
}

export async function startMockProxy({ targetUrl, rules = [], adminPath = "", port = 0 }) {
  const target = new URL(targetUrl);
  let currentRules = rules;

  const server = createServer((request, response) => {
    if (adminPath && request.method === "POST" && request.url === adminPath) {
      let raw = "";
      request.on("data", (chunk) => {
        raw += chunk;
      });
      request.on("end", () => {
        try {
          const body = JSON.parse(raw || "{}");
          currentRules = Array.isArray(body.rules) ? body.rules : [];
          response.writeHead(204);
          response.end();
        } catch {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid rules" }));
        }
      });
      return;
    }

    const rule = currentRules.find((candidate) => matches(candidate, request.url ?? ""));
    if (rule) {
      const send = () => {
        if (rule.abort) {
          request.socket.destroy();
          return;
        }
        const body = rule.body === undefined ? {} : rule.body;
        response.writeHead(rule.status ?? 200, {
          "content-type": "application/json",
          "cache-control": "no-store",
          ...(rule.headers ?? {}),
        });
        response.end(typeof body === "string" ? body : JSON.stringify(body));
      };
      if (rule.delayMs) setTimeout(send, Number(rule.delayMs));
      else send();
      return;
    }

    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: request.url,
        method: request.method,
        headers: { ...request.headers, host: target.host },
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end("proxy error");
    });
    request.pipe(upstream);
  });

  // Keep the Vite HMR socket alive. The audit itself does not need it.
  server.on("upgrade", (request, socket, head) => {
    const upstream = connect(Number(target.port), target.hostname, () => {
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n`);
      for (const [key, value] of Object.entries(request.headers)) upstream.write(`${key}: ${value}\r\n`);
      upstream.write("\r\n");
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    setRules(nextRules) {
      currentRules = nextRules;
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
