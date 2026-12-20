---
name: r-e2e
description: "Universal end-to-end verification for a running web app. Use whenever the user asks to test every feature end to end, run a full release check, verify a whole user journey from empty state to a published result, hunt bugs and bottlenecks, produce a screenshot report, or prove a build is ready for handover. Works for any stack because it reads a project adapter for the start commands, roles, routes, critical flows, and data policy, then runs an API matrix, destructive probes on database copies, a browser and mobile sweep, a performance pass, and a written report."
whenToUse: "Use for end-to-end testing, release verification, full-feature acceptance, regression across a user journey, bug and bottleneck hunting, screenshot evidence, or a pre-handover quality gate on any web application."
version: 1.14.0
---

# r-e2e: universal end-to-end verification

The job is not "run a few requests". The job is a defensible answer to one question: **can a real user get from an empty state to the final, published outcome of this product without a dead end, a leak, or a wrong number?** Everything below serves that question.

A pass is only a pass when a command or a measurement produced it. The report must be reproducible by the next person without asking you what you did.

## What to produce

1. A freeze manifest from `scripts/freeze.mjs`: one hash for the source tree, the git HEAD when there is one, and a check that the screenshots are newer than the freeze.
2. A machine record of every assertion, normally `tmp/e2e/hasil.json`, plus the ordered pass manifest from `scripts/run.mjs` when the adapter provides `.e2e/run.json`.
3. A written report plus a screenshot gallery, named with the local date of the run. The report builder must reject a finding that disagrees with the defect ledger and a gallery older than the freeze.
4. A short defect list: fixed and verified, or open with a recommendation. Never hide an open defect in prose.
5. A performance section with real medians and p95, not adjectives, plus a growth verdict from `scripts/growth.mjs` at the amplified dataset.
6. A regression verdict when a previous run exists, from `scripts/compare-runs.mjs`.
7. A permission matrix from `scripts/permission-matrix.mjs`: every route, every role, expected versus observed access.
8. A response-shape diff from `scripts/snapshot-shape.mjs` taken with several samples, so a nullable field is recorded as nullable instead of appearing as a false break.
9. A budget verdict from `scripts/check-budgets.mjs`: every p95 and max inside the adapter.
10. A visual diff from `scripts/visual-diff.mjs`, against a previous sweep with the same viewport and data, with live regions masked and the dataset identity checked.
11. A state audit from `scripts/state-audit.mjs`: loading, empty, and error screens are actually reachable, forced by request interception rather than a proxy.
12. An accessibility audit from `scripts/a11y.mjs`: contrast at the rendered size, keyboard focus order, 320px reflow, and reduced-motion behaviour.
13. A stability report from `scripts/stability.mjs`: repeat the matrix or the edge probes, resetting the dataset between repeats, and flag flaky checks.
14. Database checks from `scripts/db-integrity.mjs` and an OpenAPI check from `scripts/openapi-check.mjs` when the project has those contracts.
15. A security-headers verdict from `scripts/security-headers.mjs`: CSP, clickjacking protection, nosniff, referrer and permissions policy, HSTS where the base URL is https, forbidden leak headers, and the flags on every cookie the checked responses set. Cookie values are never recorded.
16. A coverage verdict from `scripts/check-coverage.mjs`: every area the adapter declares is present with at least its declared checks, and the total is not below the baseline. A green matrix over fewer checks is a skipped block, not a pass.
17. A gallery verdict from `scripts/check-gallery.mjs`: every screenshot in the gallery (searched recursively) is newer than the freeze manifest, and the gallery is not empty or below the adapter's minimum count. The manifest is read, never rewritten, so the check runs in CI as its own step.
18. A rendered-UI defect audit from `scripts/ui-audit.mjs`: broken assets, clipped text, covered controls, stuck loading markers, common runtime error text, mixed content, 5xx and failed requests.
19. A semantic coverage verdict from `scripts/check-coverage.mjs`: every declared write action, business rule, boundary probe, performance minimum, and required run step has passing evidence. Use `scripts/check-steps.mjs` when a production build or typecheck must be proven after freeze.
20. A complete feature verdict: every critical journey in `.e2e/coverage.json` has a passing `suite.feature(...)` assertion after the flow reaches its terminal outcome and the persisted state is re-read. A route rendering or an HTTP 200 alone is not feature evidence.
21. A flow-completion verdict: critical journeys use `suite.flow(...)` to persist ordered step progress as they run. A failed, still-running, missing, or out-of-order journey is reported instead of disappearing when the process stops early.

## Read the project adapter first

This skill is deliberately stack-agnostic. Before any command, read `.e2e/PROJECT.md` in the repository. It supplies:

- how to start the app and where it listens,
- how to reset and copy the database,
- which roles exist and the **names** of the environment variables holding their credentials,
- the routes and critical user flows,
- the data that must never appear in a screenshot or report,
- the performance budgets and the report language.

Also read `.e2e/run.json` when it exists. It is the project's ordered pass: freeze, typecheck, build, seed a copy, start the copy, run the matrix, run the probes, scan. `scripts/run.mjs` executes it, stops at the first failure, starts and stops background servers, checks evidence totals, and writes `tmp/e2e/run-manifest.json`.

Read `.e2e/product-capabilities.json` when present before concluding that the
declared flows are complete. Use it to compare product intent with implemented
UI/API and test evidence; do not treat the test inventory alone as the product
specification.

If the file is missing, create it from `templates/PROJECT.md` and fill it from the repository README, compose file, or a short interview with the user. Do not guess credentials, and do not write a real secret into the adapter. It holds variable names, never values.

The adapter is project-local. The reusable skill stays generic, so the same method works on the next repository.

## Product capability gap analysis

Before treating a test pass as feature completeness, inspect the product intent
inventory in `.e2e/product-capabilities.json` alongside the PRD/user stories,
routes, OpenAPI document, UI source, and matrix. The inventory is a checklist of
expected capabilities, not a guessed CRUD policy: every expected action must
cite its source, and a read-only entity is valid when product intent says so.
When a source is absent or ambiguous, report a **product decision needed**, not
a confirmed defect.

For each capability action, reconcile:

1. **UI:** Is there a reachable, role-appropriate route/control and a complete
   user journey? A selector or route alone does not prove the action works.
2. **API:** Is the required operation in OpenAPI and `.e2e/ui-api-coverage.json`,
   observed from the expected screen when UI-triggered, and status/shape checked?
3. **Behaviour:** Does a passing matrix assertion exercise the action and
   verify persisted state, permissions, errors, and relevant invariants?
4. **Parity:** Do the UI and API support the same required action and roles?
   Flag API-only operations that have no UI only when the product intent
   requires a UI; flag UI controls with no corresponding operation/assertion.

Classify findings as **confirmed gap** (explicit source and missing evidence),
**suspected gap** (reasonable but uncited expectation), **mismatch/defect**
(implemented UI/API contradicts the source), or **decision needed**. For each,
record the requirement/source, entity/action/role, missing UI/API/test evidence,
user impact, and a proposed change. Do not silently add create/edit/delete just
because an entity exists. Once product owners approve a suspected capability,
add it to the inventory and coverage contract so the next run fails until it
is implemented and proven.

Run `scripts/check-capabilities.mjs` after the UI sweep, API/UI reconciliation,
and matrix. Pass `--permissions` when role access is part of the requirement:

```sh
node scripts/check-capabilities.mjs \
  --inventory .e2e/product-capabilities.json \
  --ui tmp/shots/sweep.json \
  --matrix tmp/e2e/hasil.json \
  --api tmp/e2e/ui-api-coverage.json \
  --permissions tmp/e2e/permissions.json \
  --out tmp/e2e/capability-gaps.json
```

The gate checks each action against its required UI route, declared and
observed endpoint, passing matrix assertion, and optional role evidence. If
`modules` are listed, it also checks capability-to-module references, that
action routes belong to that module, and that every declared module route
appears in the sweep. The JSON report groups actions and gaps by module. It
exits nonzero for source-backed confirmed gaps; uncited expectations are
labeled suspected/decision-needed instead of becoming confirmed defects. The
report does not invent features from entity names.

Run `scripts/discover-capability-candidates.mjs` alongside this gate. Give it
the API evidence and, when available, the configured route inventory with
`--routes`. It finds UI routes and API operations not mapped to any capability
and low-confidence conventional CRUD siblings (for example, collection GET
with no POST). Treat every output as a product-review candidate, never as a
defect or a request to implement CRUD without a source requirement. The agent
must additionally review PRD/user stories, module route registration, and
domain models; static evidence cannot semantically discover a capability absent
from both the code/API and the supplied product documentation.

## Run order

The screenshots, the final green run, and the destructive probes need three different data states. Keep this order unless the project adapter explains why it cannot.

1. **Freeze and baseline.** No source file may still be changing. Write the tree manifest, start from a known dataset, run the project's typecheck/build, start the app, confirm health, and run the existing smoke test.
2. **Matrix on the main dataset.** The full API and flow matrix creates the scenario that the screenshots will show. Record the entity ids the later browser steps need.
3. **Browser pass on the main dataset.** Desktop, mobile, every role, and the public or signed-out surface. If the browser flow writes data, retake the screenshots whose numbers changed.
4. **Final green run on a freshly seeded copy.** Copy or reseed the dataset, start a second instance, and run the same matrix against it. This is the 0 FAIL gate for the final code. It must not touch the screenshot dataset. Run it on two fresh copies; a block that only passes on used data is a harness defect.
5. **Destructive probes on a second copy.** Races, forced deletes, rate limits, and lockouts run here, never on the dataset the gallery shows.
6. **Performance pass.** Run it after the screenshots you intend to keep, because probes may write rows. Then measure the amplified copy and project the budget.
7. **Report.** Sync the defect ledger, build Markdown, HTML, and PDF from the evidence, and verify the freeze, the ledger, and every image. The builder refuses a stale gallery, a missing image, a status disagreement, and an empty PDF.

If the main dataset is reset after the screenshots, the gallery no longer describes the shipped state. That is a report defect, not a convenience.

## Rules that keep the result trustworthy

- **Evidence over claims.** Never write "works" or "PASS" without the command output or the measured DOM value behind it.
- **Screenshots come from the dataset you keep.** Only copies may be damaged. Record the copy path and port in the report.
- **Secrets live in the environment.** Read credentials from `E2E_*` variables named in the adapter. Never commit `.env`, tokens, cookies, or real passwords. Redact them from logs before pasting into a report.
- **Protect people in the data.** Names, account numbers, emails, phone numbers, addresses, and identity numbers are personal data. Use seeded or synthetic data for screenshots, or redact before publishing. Read `references/security.md` before the first screenshot.
- **Do not test while the tree is moving.** If another process is editing source, wait until the typecheck exits 0 and file mtimes stop changing. A test against a half-saved file is worthless.
- **Keep domain invariants.** Money, stock, vote counts, quotas, and permissions need an explicit invariant, then a check that the sum of the parts equals the whole. A page that renders is not a correct ledger.
- **Never lock real accounts.** Rate-limit and lockout probes use throwaway users and a disposable dataset.
- **A fix is done when** the failing case is green on a fresh copy, the full matrix is 0 FAIL, and the project defect ledger is updated. A security control needs a behavioural check, not code inspection alone.
- **Say what you did not verify.** If the model cannot view images, report the DOM measurements and say visual judgement is left to a human.

## What counts as PASS

The project adapter may tighten these defaults. It must not silently loosen them.

**API matrix.** Every assertion prints PASS, the evidence file reports 0 failed, and `check-coverage.mjs` reports 0 violations against `.e2e/coverage.json`: every declared area present at or above its minimum, no undeclared area, and the total not below the baseline. A total lower than the baseline means a block was skipped.

**UI-to-API coverage.** Each required operation is declared in
`.e2e/ui-api-coverage.json` with its expected statuses, UI route(s), and
passing API-matrix assertion label(s). Run `scripts/check-ui-api.mjs` against
the browser sweep and matrix evidence, passing `--spec openapi.json` when the
application publishes OpenAPI. In that mode every declared OpenAPI operation
under `paths` must appear in the contract, and extra declarations fail. OpenAPI
`webhooks`, callbacks, and referenced path items are explicitly rejected rather
than silently omitted; cover those with their appropriate webhook/callback
matrix checks. It fails when a declared call was not
observed from its required screen, a status differs, a matrix assertion is
missing/failed, or an allowed UI Fetch/XHR was observed but not declared.
When OpenAPI is supplied, every inline path/query/header/cookie parameter and
every inline request-body object property must have a `parameterChecks` entry
with passing matrix assertions for `valid`, `invalid`, and `boundary` cases.
The gate checks that each case label exists and passes; it does not synthesize
values or claim the tested values are exhaustive. OpenAPI parameter/request-body `$ref` entries
are rejected until expanded inline, so they cannot silently disappear from the
inventory.
For query/body/header/cookie parameters, the browser recorder also stores only
field names (never submitted values) and the gate requires a required UI field
name to appear in an observed request. Valid/invalid/boundary matrix assertions
still prove behaviour; the name match alone does not prove the submitted value.
Same-origin calls are included by default. For a separately hosted API, list
each exact `http(s)` origin in the routes adapter's top-level `apiOrigins`
array; wildcard origins, URL paths, credentials, and query strings are not
accepted. Third-party origins remain excluded unless deliberately allowlisted.
Path parameters use `{id}`. Operations that are not initiated by a UI (such as
inbound webhooks) may use `uiRoutes: []`, but still require passing matrix
assertions. This gate proves only the explicitly declared
contract and the actions actually exercised by the sweep; inspect every
interactive action, role, and state needed to build the complete contract.
To find missing or incorrect UI controls, declare critical journeys and required
UI assertions in the project matrix. The generic UI audit catches common
mechanical defects, but cannot infer product intent or which controls ought to
exist.

**Browser sweep.** Every route reports all of:

- the configured page marker is present,
- the address equals the intended path (no silent redirect to login),
- horizontal overflow is zero,
- the console and page error buffers are empty,
- every image has an `alt` attribute,
- `<html lang>` is not empty,
- every control has an accessible name.

Routes may also declare `requiredSelectors`, CSS selectors for product-critical
controls or content that must be present and visible in that route. A missing
selector fails the sweep. This is an explicit expectation list; it does not
discover controls the product ought to have.

Duplicate ids and small touch targets are recorded as diagnostics. Touch targets are a separate verdict: a fine pointer will report small controls that a coarse pointer may enlarge, so only call it a defect after emulating touch or when the control has no coarse-pointer rule.

A sweep with `--baseline` also fails on a route that used to pass, a new console error, a new overflow, or a new unnamed control.

**Performance.** Default budgets, override in the adapter:

- no read endpoint above 100 ms p95 on the normal dataset,
- any endpoint whose cost grows linearly with the whole table is a growth flag,
- any projection above 250 ms at 10x the current data is a bottleneck to report,
- a first-load bundle above 500 kB is reported, not ignored.
- Take at least 15 sequential samples per endpoint; five samples are not enough for a defensible p95.
- Declare a broad endpoint set in `.e2e/coverage.json` (template minimum: 12), and compare the same set on a verified disposable dataset at least 10x the baseline row count. Record `dataset: { label, rows }` in the matrix evidence via `createSuite({ dataset: { label, rows } })`; a staging dataset at its current size does not prove scale behaviour.

After collecting matrix, browser, budget, and (when available) scaled-dataset
evidence, run `scripts/performance-audit.mjs` to rank slow endpoints and surface
p95/max budget breaches, high tail variance, dataset-growth regression, and slow
browser navigation timings:

```sh
node scripts/performance-audit.mjs \
  --evidence tmp/e2e/hasil.json \
  --ui tmp/shots/sweep.json \
  --budgets .e2e/budgets.json \
  --scaled tmp/e2e/hasil-scaled.json \
  --out tmp/e2e/performance-audit.json
```

Treat flags as profiling leads, not root-cause claims. Trace slow API paths and
inspect query plans/downstream calls; compare repeated controlled UI runs for
navigation timing; compare query plans and row scans for growth regressions.
UI navigation timings are one sample per sweep, not stable percentiles. Confirm
a bottleneck with repeated measurements and a profiler/trace before prescribing
a specific fix.

**Fix scope.** Fix proven high and medium defects. A low or design-level defect may stay open with a recommendation when it is out of scope, but never leave a proven high open and never quietly downgrade one.

**Required build steps.** A production build intentionally omitted because another agent is editing the tree is **not verified**. Record it as skipped/absent; do not mark it green or claim release readiness. Run `scripts/check-steps.mjs --manifest tmp/e2e/run-manifest.json --require typecheck,build --freeze tmp/e2e/freeze.json` after the tree is stable. It rejects skipped steps, allow-failure steps, failures, and steps that predate the freeze.

**A regression gate.** When a previous run exists, `scripts/compare-runs.mjs` must report 0 regressions and no removed checks. A failed route that used to pass blocks the release even if the rest of the matrix is green.

**Permission matrix.** Every role and route pair must equal its declared expectation. One `allow` where `deny` was expected is a finding, not a warning.

**Response shapes.** `snapshot-shape.mjs --compare` must report 0 breaking changes. Additions are allowed and listed.

**Budgets.** `check-budgets.mjs` must report 0 violations. A breach fails even when the endpoint answers correctly.

**Semantic coverage.** Declare `features`, `writeActions`, `businessRules`, `probes`, `performance`, and `requiredSteps` in `.e2e/coverage.json`. For every `features` entry, execute the whole user journey from a clean starting state through its expected final state; re-read persisted state and verify visible UI where applicable, then use `suite.feature(name, ...)` for the final assertion. A route render or HTTP 200 alone is not enough. Other passing checks carry tags through `suite.action(entity, verb, ...)`, `suite.rule(name, ...)`, `suite.probe(kind, ...)`, or `suite.invariant(...)`. Missing feature journeys, create/edit/delete, webhook simulation, impersonation execution, billing/commission/payout/refund/quota/provisioning/signature/payment rules, race/rate-limit/destructive probes, endpoint breadth, samples, amplified evidence, or required build steps fail closed.

For critical user journeys, use the incremental flow journal as well as
`suite.feature`. Start with `const flow = suite.flow("order-create",
["open-form", "submit", "reload-and-verify"])`; call `flow.begin(name)` before
an awaited operation, then `flow.step(name, ok, detail)` after it returns. Call
`flow.complete(label, persistedStateIsCorrect, detail)` only at the terminal
state. Catch exceptions and call `flow.fail(label, error)` before rethrowing.
For operations that can hang, prefer
`await flow.runStep(name, ({ signal, correlationId }) => operation({ signal, correlationId }), { timeoutMs })`;
the helper aborts cooperatively, records a timeout as failure, and keeps a
heartbeat timestamp while the step is waiting.
Use `flow.correlationId` as `{ correlationId: flow.correlationId }` in
`client.call(...)`; the client sends `x-e2e-correlation-id`, browser evidence
records that synthetic ID, and webhook capture retains it to join API,
callback, and matrix evidence. Do not replace an app's trace IDs or put
credentials/personal data in this header.

The suite atomically writes `<evidence-file>.flows.json` on start and after
each step, so an interrupted process leaves the flow marked `running` at its
last step. Set `requireFlowCompletion: true` in coverage and pass that journal
with `check-coverage.mjs --flows ...`; absent, failed, or unfinished flows fail
closed. `flowStaleAfterMs` (or `--stale-after-ms`) labels a running flow stalled
when its current step makes no progress beyond that threshold. This is detected
on the next coverage check, not by a separate background process. Configure
request/step timeouts so hung operations eventually produce a failure, and keep
the journal if the process is terminated first.

**Rendered UI defects.** `ui-audit.mjs` supplements the route sweep by checking failed images/assets, clipped visible text, controls covered by another element, stuck loading markers, common fatal-error text, mixed content, and failed requests. Add product-specific loading/error selectors and intentional exceptions to the routes adapter; do not broadly ignore failures to get a green result.

**Security headers.** `security-headers.mjs` must report 0 failures. A missing CSP, a missing clickjacking defence, a cookie without HttpOnly, or SameSite=None without Secure fails the gate even when the page renders and the login works. HSTS and the cookie Secure flag are skipped over plain http, where browsers reject them, and required automatically once the base URL is https.

**Visual diff.** Every checked route is under the configured percentage of changed pixels. A missing baseline is a failure unless the adapter marks the route as new.

**State audit.** Every declared loading, empty, and error state is reachable and shows its expected text or selector.

**Stability.** No flaky check and no failing check across the repeats. One flip is a finding.

**Database and OpenAPI.** 0 database violations and 0 breaking shape errors against the published contract.

## Phases

### Phase 0: freeze and baseline

1. Check files modified in the last 30 minutes. If source is moving, wait.
2. Freeze the tree and keep the manifest:

   ```bash
   node scripts/freeze.mjs --root . --config .e2e/freeze.json --out tmp/e2e/freeze.json
   ```

   The manifest holds a sha256 per source file, one tree hash, and the git HEAD. At the end of the run, compare the current tree with it; a different hash means the evidence was captured while the tree moved. With `--compare`, the previous manifest is read before the new one is written, and `--shots` are checked against that earlier freeze — never against the verification run itself. The same gallery check runs standalone against the saved manifest:

   ```bash
   node scripts/check-gallery.mjs --freeze tmp/e2e/freeze.json --shots docs/screenshots/<run> --json tmp/e2e/gallery.json
   ```
3. Run the adapter's typecheck and build. A failing build is the first finding, not a reason to skip the browser pass.
4. Start the app. Confirm the health endpoint and the web entry both answer. If only one address family answers (IPv6 `localhost` but not `127.0.0.1`), fix the probe base or the server binding before blaming the app; the browser engine already swaps `localhost` and `127.0.0.1` once and prints a warning.
5. Reset to the baseline dataset only when no screenshot session is in progress.
6. Run the project's existing smoke test once, or run `.e2e/run.json` with `scripts/run.mjs`.

### Phase 1: the API matrix

Write or extend a harness that walks the entire domain lifecycle in one run, in this order:

1. anonymous access and auth failure,
2. one login per role, with the permissions each role should and should not hold,
3. create, read, update, delete for every entity, including validation and conflict cases,
4. the state machine of the main entity, from draft to published, including every refusal,
5. the public or signed-out surface,
6. data invariants and role boundaries,
7. edge cases: pagination, filters, sorting, uploads, exports, idempotency, timestamps, and audit entries.

Read `references/method.md` for the check-writing rules and the failure-triage order. Most first-run failures are a wrong expectation or a state leak, not a product defect. Fix the harness first, re-run, then judge the product.

Then record the shape of the main responses, not their values:

```bash
node scripts/snapshot-shape.mjs --manifest .e2e/shapes.json --out tmp/e2e/shapes.json --samples 5
```

Keep that file as the contract baseline. Compare it on the next run; a removed field or a changed type is breaking, a new field is not. Five samples matter: one response can hide that a field is nullable. When the newer snapshot used more samples than the baseline, a new nullable field is reported as WIDENED, not BREAKING, because the baseline never saw the null case. `--strict-nullable` restores the strict rule.

If the project publishes an OpenAPI document, validate the snapshot against it:

```bash
node scripts/openapi-check.mjs --spec openapi.json --manifest .e2e/shapes.json --shapes tmp/e2e/shapes.json
```

### Phase 2: final green run on a copy

Copy the dataset, start a second instance on a different port, and run the matrix with the adapter's base URL override. It must be 0 FAIL. Do not take screenshots from this run.

A matrix that passes on the used dataset and fails on a freshly seeded copy is a harness defect, not a product defect. The usual cause is a block that relies on rows created by an earlier run, a one-time migration, or a fixture that was never rebuilt. Fix the harness so the block creates its own state, then run it again. Repeating the matrix twice on two fresh copies is the cheapest proof, and `scripts/stability.mjs --repeat 2 --before "<reseed command>" -- <matrix command>` turns it into a gate: a check that passes once and fails once is reported as flaky.

### Phase 3: destructive and boundary probes

Read `references/method.md` for the probe list. Typical:

- two concurrent writes that should not both succeed,
- a forced delete that must respect foreign keys,
- a rate limit with rotating headers and a second identity,
- a permission check from every role,
- a state transition after the entity is frozen or closed.

Run every probe on the disposable copy. Each probe needs an expected result before it runs. `references/domains.md` adds the domain-specific probes for money, inventory, jobs, files, real-time, multi-tenant, search, privacy, GraphQL, and email.

Then run the permission matrix, because the UI can hide a route while the route still renders for the wrong role:

```bash
node scripts/permission-matrix.mjs \
  --base "$BASE_URL" \
  --routes .e2e/routes.json \
  --roles admin,operator,pengesahan,anonymous \
  --out tmp/e2e/permissions.json
```

The routes file declares a default per role and an `access` override per route. A denied route is detected by the adapter's `denyText`, a signed-out route by the login address. Credentials come from the env names in the role block.

Then run the security-headers gate, because a working login that sets a cookie without HttpOnly is still a finding:

```bash
node scripts/security-headers.mjs --config .e2e/security-headers.json \
  --out tmp/e2e/security-headers.json
```

Give it the pages and the login response; the template lives at `templates/security-headers.json`. Redirects are not followed, so a login that answers 302 is checked as that 302, cookie included.

Then force the loading, empty, and error states through request interception:

```bash
node scripts/state-audit.mjs --config .e2e/states.json --out tmp/e2e/states.json --sign-in
```

The Fetch domain replaces a matching API response with an empty body, a failure, or a delayed body inside the page. No proxy process is involved and the real API is untouched. A screen that only works with data is not finished. When a screen depends on session-scoped client state (for example the active store of a multi-store SPA), declare `storage` in the states config: after sign-in the keys are written to `sessionStorage`, the login page is reloaded, and the state is forced in that session.

For a race that appears intermittently, repeat the probe, resetting the dataset between repeats, and report flaky checks:

```bash
node scripts/stability.mjs --repeat 10 \
  --before "node scripts/reset-edge-copy.mjs" \
  --evidence "tmp/stability/run-{i}.json" -- \
  node scripts/e2e-edge.ts
```

### Phase 4: browser and screenshot pass

Read `references/browser.md`. It covers the desktop and mobile sweep, multi-role sessions, a multi-step kiosk or wizard flow, public pages, touch-target measurement, and screenshot discipline.

`templates/routes.json` and `scripts/sweep.mjs` are the starting point. The sweep is config-driven, so the same script works on the next project after the routes file changes. It fails on a missing page marker, a redirect to login, horizontal overflow, a console error, a missing `lang`, an unnamed control, or an image without an `alt` attribute. It records small touch targets and duplicate ids as diagnostics.

The sweep records same-origin Fetch/XHR by default. If the app uses a separate
API origin, allowlist its exact origin in top-level `apiOrigins` in the routes
adapter. The sweep then records allowed Fetch/XHR method, path, status, and type
per route in `network.apiRequests`; query strings are omitted. Reconcile those requests
with the API matrix using `scripts/check-ui-api.mjs` before calling API
coverage complete.

Run it once as an admin and once signed out. Compare a new sweep with the previous one with `--baseline`, and compare a new matrix with `scripts/compare-runs.mjs`. A route that used to pass and now fails is a regression, even if the page still renders.

Use `redact` in the routes file, or the global selector list, to cover personal data before the screenshot. The redaction is applied in the page and affects the image, not the DOM on disk.

After the sweep, diff the pages against the previous screenshot set:

```bash
node scripts/visual-diff.mjs --base "$BASE_URL" --routes .e2e/routes.json \
  --baseline tmp/shots/previous --out tmp/e2e/visual.json \
  --diff-dir tmp/e2e/diffs --mask "[data-e2e-volatile]" \
  --data-cmd "node scripts/data-hash.mjs" --sign-in
```

The baseline and the current run must use the same viewport, theme, data, and redaction selectors. A layout break that changes no text and causes no overflow only shows up here. Two honest captures still differ on live regions: declare them once as `visualMask` in the routes file, or pass `--mask`, and their rectangles are ignored in both images. The baseline directory records its viewport, timezone, locale, and an optional dataset hash in `.r-e2e-visual.json`; a comparison across a different viewport or dataset is refused unless `--allow-data-drift` is passed, because it measures nothing.

Run the accessibility gate on the same routes. Contrast is measured at the rendered size, focus is walked with Tab, reflow is measured at 320px, and reduced-motion behaviour is sampled:

```bash
node scripts/a11y.mjs --base "$BASE_URL" --routes .e2e/routes.json \
  --out tmp/e2e/a11y.json --shots tmp/shots/a11y --sign-in
```

Touch targets are a separate verdict. Run the sweep with `--touch` at a phone viewport; it emulates a coarse pointer and ignores a control whose visible box is small when an invisible box keeps every point of a 44px square on it.

### Phase 5: performance

Use the adapter's benchmark list. Record median, p95, and max. Look for growth, not just today's number:

- loops that read the whole table into application memory,
- one query per row,
- correlated subqueries that grow with the number of entities,
- payloads that ship more fields than the screen needs,
- bundles that load a heavy library on every route.

Then enforce the adapter budgets:

```bash
node scripts/check-budgets.mjs --evidence tmp/e2e/hasil.json --budgets .e2e/budgets.json
node scripts/check-budgets.mjs --evidence tmp/e2e/hasil.json \
  --budgets .e2e/budgets.json --min-endpoints 12 --min-samples 15
```

A budget breach is a finding even when the feature works. `compare-runs.mjs` reports a slower endpoint; `check-budgets.mjs` decides whether it crossed the line.

Then measure growth, not just today's number. Seed a copy with more rows, rerun the same benchmark, and point the growth config at both evidence files:

```bash
node scripts/growth.mjs --config .e2e/growth.json
```

Use `--require-measured` (or `"requireMeasured": true`) when a projection is not acceptable. The template requires an amplified comparison; staging data alone and five samples must not be reported as a scale audit.

Run the rendered display audit alongside the route sweep:

```bash
node scripts/ui-audit.mjs --base "$BASE_URL" --routes .e2e/routes.json \
  --out tmp/e2e/ui-audit.json --sign-in
```

After an ordered pass, verify explicitly required steps against the freeze. An omitted production build stays unverified and makes this gate fail:

```bash
node scripts/check-steps.mjs --manifest tmp/e2e/run-manifest.json \
  --require typecheck,build --freeze tmp/e2e/freeze.json --out tmp/e2e/steps.json
```

A measured ratio at the amplified dataset is the strongest projection. Without the amplified run the tool projects linearly and labels the row `projected`; that is an assumption, state it as one.

Then check the data itself, when the adapter provides trusted queries:

```bash
node scripts/db-integrity.mjs --checks .e2e/db-checks.json --out tmp/e2e/db.json
```

Orphans, duplicates, a negative counter, and a total that no longer matches its parts do not always show up through the API. Run these checks on the copy, never on production.

### Phase 6: fixes

Fix only what the run proves, and change the layer that owns the behaviour. Read the file before editing.

After a fix, rerun the failing scenario and the full matrix on a fresh copy. A changed permission check can silently break another role, and only the matrix catches that.

### Phase 7: report

Use `templates/report.md`. It is authoritative and has nine sections:

1. summary,
2. method,
3. scenario,
4. results per area,
5. findings,
6. performance,
7. screenshots,
8. final verification,
9. priority recommendations.

Update the project defect ledger before writing the report, so fixed and open items agree with the evidence. The builder enforces the agreement: a finding that is in the report but not the ledger, or whose status differs, fails the build.

Generate the report from the evidence instead of retyping it:

```bash
node scripts/build-report.mjs \
  --evidence tmp/e2e/hasil.json \
  --sweep tmp/shots/sweep.json \
  --scenario .e2e/report.json \
  --ledger .e2e/known-issues.md \
  --freeze tmp/e2e/freeze.json \
  --screenshots docs/screenshots/<run> \
  --out-md docs/e2e-report-<date>.md \
  --out-html docs/e2e-report-<date>.html \
  --pdf docs/e2e-report-<date>.pdf
```

The builder rejects a missing screenshot, a stale gallery (older than the freeze), a ledger mismatch, and a PDF with no embedded images. It renders the PDF itself with headless Chrome, so no browser daemon is needed.

The scenario file is optional. It supplies the product name, method, scenario table, findings, verification table, and recommendations; the measured tables and gallery come from the evidence files.

## Self-test

Before trusting a change to the helpers, run:

```bash
node scripts/selftest.mjs
```

It starts a local fixture server, exercises the runner, the comparison, the report builder, the scanner, the PNG diff, the multi-sample shape merge, the freeze and run helpers, and then runs `fixtures/canary/check.mjs`. The canary app carries known defects: a changed field type, a budget breach, a secret, a moved tree, a scaling breach, a ledger mismatch, an unnamed control, low contrast, 320px overflow, and bare security headers with an unflagged cookie. Every gate must fail on its own defect; a green gate on the broken fixture is the bug. Browser canaries are skipped, not passed, when Chrome is absent.

## References

- `references/method.md`: matrix design, failure triage, probes, invariants, performance, freeze, growth.
- `references/domains.md`: extra probes for auth, money, inventory, jobs, files, real-time, multi-tenant, search, accessibility, privacy, GraphQL, and email.
- `references/browser.md`: Chrome over the DevTools protocol, emulation, sweeps, multi-role flows, masks, touch targets, screenshots.
- `references/security.md`: personal data, redaction, secret scanning, allowlists, public repository checklist.
- `references/report.md`: report structure, severity, evidence style, ledger and PDF gates.
- `templates/PROJECT.md`: the adapter to fill for each project.
- `templates/run.json`: ordered pass with background servers, evidence, and expectations.
- `templates/freeze.json`: what the evidence must cover.
- `templates/routes.json`: route list for the browser sweep.
- `templates/report.md`: report skeleton.
- `templates/states.json`: loading, empty, and error cases.
- `templates/shapes.json`: response-shape manifest.
- `templates/budgets.json`: performance thresholds.
- `templates/growth.json`: base and amplified measurement.
- `templates/scan-allow.json`: documented exemptions for the scanner.
- `templates/db-checks.json`: database integrity checks.
- `templates/security-headers.json`: required response headers and cookie flags, and the responses to check.
- `templates/coverage.json`: per-area minimums plus required write actions, business rules, probes, performance breadth, samples, amplified evidence, and build steps.
- `templates/product-capabilities.json`: source-backed expected user capabilities/actions for UI/API/role gap analysis; not an assumed CRUD checklist.
- `templates/ui-api-coverage.json`: required UI-triggered API operations, expected statuses, routes, and matrix assertion labels.
- `fixtures/canary/`: a tiny app with known defects; proves every gate fails on its own bug.
- `scripts/example-matrix.mjs`: a minimal matrix harness to copy.
- `scripts/lib/runner.mjs`: HTTP client, assertions (including sum-of-parts invariants), polling, retry, GraphQL, evidence, benchmark, pagination walks, concurrent probes, SSE and WebSocket collectors.
- `scripts/lib/browser.mjs`: Chrome launch, CDP page session, emulation, interception, cookies, screenshots.
- `scripts/lib/png.mjs`: PNG decode, masked pixel diff, encode.
- `scripts/sweep.mjs`: config-driven browser sweep with accessibility, touch, and baseline gates.
- `scripts/check-ui-api.mjs`: fail when observed UI calls, required endpoint routes/statuses, and passing matrix assertions disagree.
- `scripts/check-capabilities.mjs`: compare source-backed product actions with UI routes, observed API operations, matrix assertions, and optional role evidence.
- `scripts/discover-capability-candidates.mjs`: infer low-confidence capability candidates from unmapped UI routes/API operations and missing conventional REST siblings for product review.
- `scripts/performance-audit.mjs`: rank measured endpoint/UI latency signals and give investigation leads without claiming root cause.
- `scripts/compare-runs.mjs`: fail on a check, route, or performance regression between two runs.
- `scripts/permission-matrix.mjs`: run every route as every role and compare with the declared expectation.
- `scripts/snapshot-shape.mjs`: record and compare API response shapes with several samples.
- `scripts/check-budgets.mjs`: enforce per-endpoint p95 and max budgets from the adapter.
- `scripts/growth.mjs`: compare base and amplified measurements and project the budget.
- `scripts/visual-diff.mjs`: masked pixel diff with a dataset-identity guard.
- `scripts/state-audit.mjs`: force loading, empty, and error responses through Fetch interception.
- `scripts/a11y.mjs`: contrast, focus order, 320px reflow, reduced motion.
- `scripts/freeze.mjs`: tree hash, git HEAD, stale screenshot check (against the compared freeze, recursive, empty gallery fails).
- `scripts/run.mjs`: ordered pass with background servers, evidence expectations, and a manifest.
- `scripts/stability.mjs`: repeat a command, with optional dataset reset hooks, and report flaky checks.
- `scripts/crawl.mjs`: discover same-origin routes and build a sweep list.
- `scripts/db-integrity.mjs`: run trusted database checks from the adapter.
- `scripts/openapi-check.mjs`: validate recorded shapes against an OpenAPI document.
- `scripts/webhook-capture.mjs`: receive an outgoing webhook and inspect the request.
- `scripts/smtp-capture.mjs`: receive outgoing email with a minimal local SMTP sink.
- `scripts/security-headers.mjs`: CSP, clickjacking, nosniff, referrer/permissions policy, HSTS, forbidden headers, and cookie flags from the adapter.
- `scripts/check-coverage.mjs`: fail when a declared area is missing, below its minimum, undeclared in the adapter, or the total shrinks below the baseline.
- `scripts/check-steps.mjs`: require named ordered-pass steps to run and pass after the freeze.
- `scripts/ui-audit.mjs`: fail on common rendered display defects, fatal page states, and failed assets.
- `scripts/check-gallery.mjs`: fail when a gallery image (recursive) is older than the freeze manifest, or the gallery is empty/below the minimum count; reads the manifest, never rewrites it.
- `scripts/init.mjs`: scaffold `.e2e/` from the templates without overwriting hand-edited adapter files.
- `scripts/build-report.mjs`: Markdown, HTML, and PDF with ledger, freeze, and image gates.
- `scripts/scan-sensitive.mjs`: local scanner for secrets, personal data, and absolute paths, with a reasoned allowlist.
- `scripts/selftest.mjs`: dependency-free test of the helpers, every gate, and the canary fixtures.

## Traps worth knowing

- The browser engine needs Node 22 or newer; on Node 20 it says so and stops. `--engine agent` is the only path that still uses `agent-browser`.
- A signed-in single-page app can render the login screen for a moment while it restores the session. Wait for the address to settle before measuring or screenshotting.
- Chrome resolves `localhost` to either address family. If the dev server binds only `::1`, a probe that tries `127.0.0.1` fails intermittently and looks like an app bug. Bind all interfaces, or let `resolveBase` swap and warn.
- `--print-to-pdf` resolves a relative path against Chrome's own working directory, not yours. Pass an absolute path.
- Windows argument passing can strip embedded quotes from JavaScript. Use a base64 argument for browser evaluation, or a script file.
- Build warnings on stderr can make a shell report failure even when the build succeeded. Capture the real exit code.
- A test copy made with a database tool can silently fail if the destination exists. Delete the destination first and check the row count after the copy.
- A screenshot taken before the data settles is evidence of the wrong state, not a faster result.
- Two honest captures still differ on clocks, counters, and fresh audit rows. Mask those regions; a comparison across two datasets measures the data, not the layout, and is refused for that reason.
