export function apiRequestEvidence(requests, baseUrl, apiOrigins = []) {
  if (!Array.isArray(apiOrigins)) throw new TypeError("apiOrigins must be an array of exact origins");
  const origins = new Set([new URL(baseUrl).origin]);
  for (const value of apiOrigins) {
    const url = new URL(value);
    if (url.origin !== value || (url.protocol !== "http:" && url.protocol !== "https:")) {
      throw new TypeError(`apiOrigins entries must be exact http(s) origins without paths: ${value}`);
    }
    origins.add(url.origin);
  }
  return requests.flatMap((request) => {
    const type = String(request.type ?? request.resourceType ?? "").toLowerCase();
    if (type !== "fetch" && type !== "xhr") return [];

    let url;
    try {
      url = new URL(String(request.url ?? ""));
    } catch {
      return [];
    }
    if (!origins.has(url.origin)) return [];

    const row = {
      method: String(request.method ?? request.request?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      status: Number(request.status ?? request.response?.status ?? 0),
      type: request.type ?? request.resourceType,
      queryKeys: [...new Set([...url.searchParams.keys()])].sort(),
      bodyKeys: bodyKeys(request.postData ?? request.request?.postData ?? request.body),
      headerNames: Object.keys(request.headers ?? request.request?.headers ?? {}).map((key) => key.toLowerCase()).sort(),
      cookieNames: cookieNames(request.headers ?? request.request?.headers ?? {}),
    };
    const headers = request.headers ?? request.request?.headers ?? {};
    const correlationId = Object.entries(headers).find(([key]) => key.toLowerCase() === "x-e2e-correlation-id")?.[1];
    if (typeof correlationId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(correlationId)) row.correlationId = correlationId;
    const failure = String(request.failureText ?? request.failure ?? request.failed ?? "");
    if (failure) row.failure = failure;
    if (/ERR_ABORTED/i.test(failure)) row.pending = true;
    return [row];
  });
}

function cookieNames(headers) {
  const cookie = Object.entries(headers).find(([key]) => key.toLowerCase() === "cookie")?.[1];
  if (typeof cookie !== "string") return [];
  return [...new Set(cookie.split(";").map((part) => part.trim().split("=", 1)[0]).filter(Boolean))].sort();
}

function bodyKeys(body) {
  if (body === null || body === undefined || body === "") return [];
  let parsed = body;
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      try {
        parsed = new URLSearchParams(body);
      } catch {
        return [];
      }
    }
  }
  if (parsed instanceof URLSearchParams) return [...new Set([...parsed.keys()])].sort();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const keys = new Set();
  const visit = (value, prefix = "", depth = 0) => {
    if (!value || typeof value !== "object" || depth > 2) return;
    for (const [key, child] of Object.entries(value)) {
      const name = prefix ? `${prefix}.${key}` : key;
      keys.add(name);
      if (keys.size >= 100) return;
      if (child && typeof child === "object") visit(child, name, depth + 1);
    }
  };
  visit(parsed);
  return [...keys].sort();
}

export function summarizeNetwork(requests) {
  const summary = { total: requests.length, clientErrors: 0, serverErrors: 0, networkErrors: 0, pending: 0 };
  for (const request of requests) {
    const status = Number(request.status ?? request.response?.status ?? 0);
    const failure = String(request.failureText ?? request.failure ?? "");
    if (status >= 500) summary.serverErrors += 1;
    else if (status >= 400) summary.clientErrors += 1;
    else if (/ERR_ABORTED/i.test(failure)) summary.pending += 1;
    else if (status === 0 || request.failureText || request.failed || request.failure) summary.networkErrors += 1;
  }
  return summary;
}
