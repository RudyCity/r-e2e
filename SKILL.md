---
name: r-e2e
description: "Universal end-to-end verification for a running web app. Use whenever the user asks to test every feature end to end, run a full release check, verify a whole user journey from empty state to a published result, hunt bugs and bottlenecks, produce a screenshot report, or prove a build is ready for handover. Works for any stack because it reads a project adapter for the start commands, roles, routes, critical flows, and data policy, then runs an API matrix, destructive probes on database copies, a browser and mobile sweep, a performance pass, and a written report."
whenToUse: "Use for end-to-end testing, release verification, full-feature acceptance, regression across a user journey, bug and bottleneck hunting, screenshot evidence, or a pre-handover quality gate on any web application."
version: 1.4.2
---

# r-e2e: universal end-to-end verification

The job is not "run a few requests". The job is a defensible answer to one question: **can a real user get from an empty state to the final, published outcome of this product without a dead end, a leak, or a wrong number?** Everything below serves that question.

A pass is only a pass when a command or a measurement produced it. The report must be reproducible by the next person without asking you what you did.

## What to produce

1. A machine record of every assertion, normally `tmp/e2e/hasil.json`.
2. A written report plus a screenshot gallery, named with the local date of the run.
3. A short defect list: fixed and verified, or open with a recommendation. Never hide an open defect in prose.
4. A performance section with real medians and p95, not adjectives.
5. A regression verdict when a previous run exists, from `scripts/compare-runs.mjs`.
6. A permission matrix from `scripts/permission-matrix.mjs`: every route, every role, expected versus observed access.
7. A response-shape diff from `scripts/snapshot-shape.mjs`: removed fields and type changes are breaking.
8. A budget verdict from `scripts/check-budgets.mjs`: every p95 and max inside the adapter.
9. A visual diff from `scripts/visual-diff.mjs`, against a previous sweep with the same viewport and data.
10. A state audit from `scripts/state-audit.mjs`: loading, empty, and error screens are actually reachable.
11. A stability report from `scripts/stability.mjs`: repeat the matrix or the edge probes and flag flaky checks.
12. Database checks from `scripts/db-integrity.mjs` and an OpenAPI check from `scripts/openapi-check.mjs` when the project has those contracts.

## Read the project adapter first

This skill is deliberately stack-agnostic. Before any command, read `.e2e/PROJECT.md` in the repository. It supplies:

- how to start the app and where it listens,
- how to reset and copy the database,
- which roles exist and the **names** of the environment variables holding their credentials,
- the routes and critical user flows,
- the data that must never appear in a screenshot or report,
- the performance budgets and the report language.

If the file is missing, create it from `templates/PROJECT.md` and fill it from the repository README, compose file, or a short interview with the user. Do not guess credentials, and do not write a real secret into the adapter. It holds variable names, never values.

The adapter is project-local. The reusable skill stays generic, so the same method works on the next repository.

## Run order

The screenshots, the final green run, and the destructive probes need three different data states. Keep this order unless the project adapter explains why it cannot.

1. **Freeze and baseline.** No source file may still be changing. Start from a known dataset, run the project's typecheck/build, start the app, confirm health, and run the existing smoke test.
2. **Matrix on the main dataset.** The full API and flow matrix creates the scenario that the screenshots will show. Record the entity ids the later browser steps need.
3. **Browser pass on the main dataset.** Desktop, mobile, every role, and the public or signed-out surface. If the browser flow writes data, retake the screenshots whose numbers changed.
4. **Final green run on a copy.** Copy the dataset, start a second instance, and run the same matrix against it. This is the 0 FAIL gate for the final code. It must not touch the screenshot dataset.
5. **Destructive probes on a second copy.** Races, forced deletes, rate limits, and lockouts run here, never on the dataset the gallery shows.
6. **Performance pass.** Run it after the screenshots you intend to keep, because probes may write rows.
7. **Report.** Fill `templates/report.md`, build the PDF, and check every image exists.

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

**API matrix.** Every assertion prints PASS, the evidence file reports 0 failed, and the area counts match the coverage file. A total lower than the baseline means a block was skipped.

**Browser sweep.** Every route reports all of:

- the configured page marker is present,
- the address equals the intended path (no silent redirect to login),
- horizontal overflow is zero,
- the console and page error buffers are empty,
- every image has an `alt` attribute,
- `<html lang>` is not empty,
- every control has an accessible name.

Duplicate ids and small touch targets are recorded as diagnostics. Touch targets are a separate verdict: a fine pointer will report small controls that a coarse pointer may enlarge, so only call it a defect after emulating touch or when the control has no coarse-pointer rule.

A sweep with `--baseline` also fails on a route that used to pass, a new console error, a new overflow, or a new unnamed control.

**Performance.** Default budgets, override in the adapter:

- no read endpoint above 100 ms p95 on the normal dataset,
- any endpoint whose cost grows linearly with the whole table is a growth flag,
- any projection above 250 ms at 10x the current data is a bottleneck to report,
- a first-load bundle above 500 kB is reported, not ignored.

**Fix scope.** Fix proven high and medium defects. A low or design-level defect may stay open with a recommendation when it is out of scope, but never leave a proven high open and never quietly downgrade one.

**A regression gate.** When a previous run exists, `scripts/compare-runs.mjs` must report 0 regressions and no removed checks. A failed route that used to pass blocks the release even if the rest of the matrix is green.

**Permission matrix.** Every role and route pair must equal its declared expectation. One `allow` where `deny` was expected is a finding, not a warning.

**Response shapes.** `snapshot-shape.mjs --compare` must report 0 breaking changes. Additions are allowed and listed.

**Budgets.** `check-budgets.mjs` must report 0 violations. A breach fails even when the endpoint answers correctly.

**Visual diff.** Every checked route is under the configured percentage of changed pixels. A missing baseline is a failure unless the adapter marks the route as new.

**State audit.** Every declared loading, empty, and error state is reachable and shows its expected text or selector.

**Stability.** No flaky check and no failing check across the repeats. One flip is a finding.

**Database and OpenAPI.** 0 database violations and 0 breaking shape errors against the published contract.

## Phases

### Phase 0: freeze and baseline

1. Check files modified in the last 30 minutes. If source is moving, wait.
2. Run the adapter's typecheck and build. A failing build is the first finding, not a reason to skip the browser pass.
3. Start the app. Confirm the health endpoint and the web entry both answer.
4. Reset to the baseline dataset only when no screenshot session is in progress.
5. Run the project's existing smoke test once.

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
node scripts/snapshot-shape.mjs --manifest .e2e/shapes.json --out tmp/e2e/shapes.json
```

Keep that file as the contract baseline. Compare it on the next run; a removed field or a changed type is breaking, a new field is not.

If the project publishes an OpenAPI document, validate the snapshot against it:

```bash
node scripts/openapi-check.mjs --spec openapi.json --manifest .e2e/shapes.json --shapes tmp/e2e/shapes.json
```

### Phase 2: final green run on a copy

Copy the dataset, start a second instance on a different port, and run the matrix with the adapter's base URL override. It must be 0 FAIL. Do not take screenshots from this run.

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

Then force the loading, empty, and error states through the local proxy:

```bash
node scripts/state-audit.mjs --config .e2e/states.json --out tmp/e2e/states.json --sign-in
```

The proxy replaces a matching API response with an empty body, a failure, or a delayed body. A screen that only works with data is not finished.

For a race that appears intermittently, repeat the probe and report flaky checks:

```bash
node scripts/stability.mjs --repeat 10 \
  --evidence "tmp/stability/run-{i}.json" -- \
  node scripts/e2e-edge.ts
```

### Phase 4: browser and screenshot pass

Read `references/browser.md`. It covers the desktop and mobile sweep, multi-role sessions, a multi-step kiosk or wizard flow, public pages, touch-target measurement, and screenshot discipline.

`templates/routes.json` and `scripts/sweep.mjs` are the starting point. The sweep is config-driven, so the same script works on the next project after the routes file changes. It fails on a missing page marker, a redirect to login, horizontal overflow, a console error, a missing `lang`, an unnamed control, or an image without an `alt` attribute. It records small touch targets and duplicate ids as diagnostics.

Run it once as an admin and once signed out. Compare a new sweep with the previous one with `--baseline`, and compare a new matrix with `scripts/compare-runs.mjs`. A route that used to pass and now fails is a regression, even if the page still renders.

Use `redact` in the routes file, or the global selector list, to cover personal data before the screenshot. The redaction is applied in the page and affects the image, not the DOM on disk.

After the sweep, diff the pages against the previous screenshot set:

```bash
node scripts/visual-diff.mjs --base "$BASE_URL" --routes .e2e/routes.json \
  --baseline tmp/shots/previous --out tmp/e2e/visual.json --diff-dir tmp/e2e/diffs --sign-in
```

The baseline and the current run must use the same viewport, theme, data, and redaction selectors. A layout break that changes no text and causes no overflow only shows up here.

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
```

A budget breach is a finding even when the feature works. `compare-runs.mjs` reports a slower endpoint; `check-budgets.mjs` decides whether it crossed the line.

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

Update the project defect ledger before writing the report, so fixed and open items agree with the evidence. Run the image-existence check and the sensitive-data scan before exporting the PDF and before publishing anything.

Generate the report from the evidence instead of retyping it:

```bash
node scripts/build-report.mjs \
  --evidence tmp/e2e/hasil.json \
  --sweep tmp/shots/sweep.json \
  --scenario .e2e/report.json \
  --screenshots docs/screenshots/<run> \
  --out-md docs/e2e-report-<date>.md \
  --out-html docs/e2e-report-<date>.html

agent-browser --allow-file-access open "file:///<abs>/docs/e2e-report-<date>.html"
agent-browser pdf docs/e2e-report-<date>.pdf
```

The scenario file is optional. It supplies the product name, method, scenario table, findings, verification table, and recommendations; the measured tables and gallery come from the evidence files.

## Self-test

Before trusting a change to the helpers, run:

```bash
node scripts/selftest.mjs
```

It starts a local fixture server, exercises the runner, the comparison, the report builder, and the scanner, and exits 1 on a failure. CI runs it before the secret scan.

## References

- `references/method.md`: matrix design, failure triage, probes, invariants, performance.
- `references/domains.md`: extra probes for auth, money, inventory, jobs, files, real-time, multi-tenant, search, accessibility, privacy, GraphQL, and email.
- `references/browser.md`: `agent-browser`, sweeps, multi-role flows, touch targets, screenshots.
- `references/security.md`: personal data, redaction, secret scanning, public repository checklist.
- `references/report.md`: report structure, severity, evidence style.
- `templates/PROJECT.md`: the adapter to fill for each project.
- `templates/routes.json`: route list for the browser sweep.
- `templates/report.md`: report skeleton.
- `templates/states.json`: loading, empty, and error cases.
- `templates/shapes.json`: response-shape manifest.
- `templates/budgets.json`: performance thresholds.
- `templates/db-checks.json`: database integrity checks.
- `scripts/example-matrix.mjs`: a minimal matrix harness to copy.
- `scripts/lib/runner.mjs`: HTTP client, assertions, polling, retry, GraphQL, evidence, benchmark.
- `scripts/sweep.mjs`: config-driven browser sweep with accessibility checks and a baseline gate.
- `scripts/compare-runs.mjs`: fail on a check, route, or performance regression between two runs.
- `scripts/permission-matrix.mjs`: run every route as every role and compare with the declared expectation.
- `scripts/snapshot-shape.mjs`: record and compare API response shapes, ignoring values.
- `scripts/check-budgets.mjs`: enforce per-endpoint p95 and max budgets from the adapter.
- `scripts/visual-diff.mjs`: pixel diff the live pages against a previous screenshot set.
- `scripts/state-audit.mjs`: force loading, empty, and error responses through a local proxy.
- `scripts/stability.mjs`: repeat a command and report flaky checks.
- `scripts/crawl.mjs`: discover same-origin routes and build a sweep list.
- `scripts/db-integrity.mjs`: run trusted database checks from the adapter.
- `scripts/openapi-check.mjs`: validate recorded shapes against an OpenAPI document.
- `scripts/webhook-capture.mjs`: receive an outgoing webhook and inspect the request.
- `scripts/smtp-capture.mjs`: receive outgoing email with a minimal local SMTP sink.
- `scripts/build-report.mjs`: build the Markdown and print-ready HTML from evidence.
- `scripts/scan-sensitive.mjs`: local scanner for secrets, personal data, and absolute paths.
- `scripts/selftest.mjs`: dependency-free test of the helpers, comparison, report builder, and scanner.

## Traps worth knowing

- A signed-in single-page app can render the login screen for a moment while it restores the session. Wait for the address to settle before measuring or screenshotting.
- Browser automation refs go stale after navigation. Use a role or text locator, or re-snapshot.
- Windows argument passing can strip embedded quotes from JavaScript. Use a base64 argument for browser evaluation.
- Build warnings on stderr can make a shell report failure even when the build succeeded. Capture the real exit code.
- A test copy made with a database tool can silently fail if the destination exists. Delete the destination first and check the row count after the copy.
- A screenshot taken before the data settles is evidence of the wrong state, not a faster result.
