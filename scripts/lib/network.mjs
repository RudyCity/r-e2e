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
    };
    const failure = String(request.failureText ?? request.failure ?? request.failed ?? "");
    if (failure) row.failure = failure;
    if (/ERR_ABORTED/i.test(failure)) row.pending = true;
    return [row];
  });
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
