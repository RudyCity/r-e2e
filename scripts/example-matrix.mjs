// Copy this file and the sibling lib/ folder into the project, or run it from
// the skill checkout. Replace the TODO blocks with the real lifecycle. It is
// deliberately small: the value is the shape, not the two example checks.
//
//   E2E_BASE_URL=http://127.0.0.1:3000 \
//   E2E_USER=... E2E_PASS=... \
//   node scripts/example-matrix.mjs
//
// The run writes the evidence file and exits 1 on any failure.

import { createClient, createSuite, env } from "./lib/runner.mjs";

const baseUrl = env("E2E_BASE_URL", { required: false, fallback: "http://127.0.0.1:3000" });
const suite = createSuite({ name: "example", outFile: "tmp/e2e/hasil.json" });
const client = createClient({ baseUrl });

// ------------------------------------------------------------------ public
suite.area("public");

const health = await client.call("GET", "/api/health");
suite.status("health endpoint answers", health, 200);

const anonymous = await client.call("GET", "/api/auth/session");
suite.check(
  "anonymous session has no user",
  anonymous.status === 200 && (anonymous.body?.user ?? null) === null,
  anonymous.body,
);

// TODO: add the public surface here. It must work signed out.
// const listing = await client.call("GET", "/api/public/items");
// suite.check("public listing is readable", listing.status === 200, listing.body);

// ------------------------------------------------------------------- login
suite.area("authentication");

const user = env("E2E_USER", { required: false });
const pass = env("E2E_PASS", { required: false });

if (user && pass) {
  const wrong = await createClient({ baseUrl }).call("POST", "/api/auth/login", {
    body: { username: user, password: `${pass}-wrong` },
  });
  suite.check("wrong password is rejected", wrong.status === 401, wrong.body);

  const login = await client.call("POST", "/api/auth/login", { body: { username: user, password: pass } });
  suite.status("valid credentials are accepted", login, 200);
  suite.check("session is remembered", client.cookie.length > 0);
} else {
  console.log("SKIP  set E2E_USER and E2E_PASS to exercise the signed-in matrix");
}

// -------------------------------------------------------------------- core
suite.area("core lifecycle");

// TODO: replace with the entity this product exists for.
// 1. create a draft
// 2. read it back
// 3. reject an invalid transition
// 4. publish it
// 5. assert the public surface reflects the published state
// 6. assert the invariant that ties the parts to the whole
//
// const created = await client.call("POST", "/api/items", { body: { title: "Example" } });
// suite.status("item is created", created, 201);
// const id = created.body?.id;
// const published = await client.call("POST", `/api/items/${id}/publish`);
// suite.status("item is published", published, 200);
// const publicView = await createClient({ baseUrl }).call("GET", "/api/public/items");
// suite.check("published item is visible", publicView.body?.items?.some((row) => row.id === id), publicView.body);

// --------------------------------------------------------------- invariants
suite.area("invariants");

// TODO: assert that the sum of the parts equals the whole, for money, stock,
// votes, quota, or whatever this product must never get wrong. The runner
// carries the assertion; a tolerance is for floating-point money only, and
// the label must say so.
//
// const order = await client.call("GET", `/api/orders/${created.body?.id}`);
// const lines = order.body?.lines ?? [];
// suite.invariant(
//   "line items add to the order total",
//   lines.map((line) => line.price * line.qty),
//   order.body?.total,
// );
//
// Pagination is a walk, not a first page:
// const walked = await collectPages(client, "/api/items", { pageSize: 50 });
// suite.check("no row appears twice across pages", walked.duplicates.length === 0, walked.duplicates);
// suite.check("the walk collected the declared total", walked.items.length === walked.declaredTotal, walked.declaredTotal);

// ------------------------------------------------------------------ finish
const result = suite.write();
if (result.failed > 0) process.exit(1);
