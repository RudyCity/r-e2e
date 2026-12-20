# r-e2e

[![verify](https://github.com/RudyCity/r-e2e/actions/workflows/verify.yml/badge.svg)](https://github.com/RudyCity/r-e2e/actions/workflows/verify.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node: 22+](https://img.shields.io/badge/node-22%2B-brightgreen.svg)](https://nodejs.org)

Universal end-to-end verification for a running web app, packaged as an agent skill.

`r-e2e` is not a test runner for one product. It is a method plus a set of dependency-free helpers that let an agent answer one question with evidence: can a real user get from an empty state to the published outcome without a dead end, a leak, or a wrong number?

The product knowledge lives in one adapter, `.e2e/PROJECT.md`. The same skill runs on the next repository after the adapter changes.

## Why it exists

A page that renders is not a correct ledger. A green happy path is not a release. r-e2e treats a claim as true only when a command or a measured value produced it, and it writes every result to a machine-readable file so the next person can rerun the run instead of trusting the prose.

## What is in the box

| Gate | Command | What it proves | Evidence |
| --- | --- | --- | --- |
| Freeze | `freeze.mjs` | the evidence covers one source tree, not a moving one | `tmp/e2e/freeze.json` |
| Gallery | `check-gallery.mjs` | every gallery image (recursive) is newer than the freeze; gallery not empty | `tmp/e2e/gallery.json` |
| Ordered pass | `run.mjs` | every step ran in order, servers came up, evidence totals match | `tmp/e2e/run-manifest.json` |
| API matrix | your `scripts/e2e-*.mjs` | the domain lifecycle, refusals, invariants, role boundaries | `tmp/e2e/hasil.json` |
| Permissions | `permission-matrix.mjs` | every route as every role, expected versus observed | `tmp/e2e/permissions.json` |
| Shapes | `snapshot-shape.mjs` | removed fields, changed types, nullable fields, across samples | `tmp/e2e/shapes.json` |
| Budgets | `check-budgets.mjs` | every p95 and max inside the adapter | console + JSON |
| Growth | `growth.mjs` | cost at the amplified dataset, not only today's number | `tmp/e2e/growth.json` |
| Performance audit | `performance-audit.mjs` | rank slow endpoints/UI routes and flag tail, budget, and growth anomalies | `tmp/e2e/performance-audit.json` |
| Sweep | `sweep.mjs` | marker, path, overflow, console, language, alt, names, network | `tmp/shots/sweep.json` |
| Visual | `visual-diff.mjs` | layout pixels against a previous sweep, live regions masked | `tmp/e2e/visual.json` |
| States | `state-audit.mjs` | empty, loading, and error screens are reachable | `tmp/e2e/states.json` |
| Accessibility | `a11y.mjs` | contrast, focus order, 320px reflow, reduced motion | `tmp/e2e/a11y.json` |
| Stability | `stability.mjs` | a probe repeated with the dataset reset, no flaky check | `tmp/e2e/stability.json` |
| Database | `db-integrity.mjs` | orphans, duplicates, counters, totals | `tmp/e2e/db.json` |
| Contract | `openapi-check.mjs` | recorded shapes against a published spec | console |
| Security headers | `security-headers.mjs` | CSP, clickjacking, nosniff, HSTS, cookie flags on the checked responses | `tmp/e2e/security-headers.json` |
| Coverage | `check-coverage.mjs` | every declared area present at/above its minimum, total not below baseline | console + JSON |
| Report | `build-report.mjs` | Markdown, HTML, and PDF, with ledger and image gates | `docs/e2e-report-*.{md,html,pdf}` |
| Self-test | `selftest.mjs` + canary | every helper and every gate, including deliberate failures | console |
| Scanner | `scan-sensitive.mjs` | secrets, personal data, absolute paths, with a reasoned allowlist | console + JSON |
| UI audit | `ui-audit.mjs` | broken assets, clipped content, covered controls, stuck loading, page errors, mixed content | `tmp/e2e/ui-audit.json` |
| Semantic/flow coverage | `check-coverage.mjs` | required CRUD/actions, business rules, probes, performance breadth, build steps, and completed critical journeys | `tmp/e2e/coverage-out.json` |
| Modular capability gaps | `check-capabilities.mjs` | source-backed actions and route/API/test evidence grouped by module | `tmp/e2e/capability-gaps.json` |
| Required steps | `check-steps.mjs` | typecheck/build ran successfully after the freeze; skipped or allowed failures fail | `tmp/e2e/steps.json` |

For **feature works / doesn't work** coverage, list each critical user journey in
`.e2e/coverage.json` under `features`. The matrix must execute that flow from a
clean start through its terminal outcome, re-read the saved state (and verify
the relevant UI when applicable), then record the final assertion with
`suite.feature(name, label, condition, detail)`. A route rendering or an API
returning 200 alone is not a passing feature journey. The template includes
tenant onboarding, product/order, subscription provisioning, billing through
payout, refunds, AI quota, announcement publishing, webhook simulation and
signature/retry, Midtrans payment, and impersonation start/execute/stop.

## Requirements

- Node 22 or later. The helpers use global `fetch`, `WebSocket`, and top-level await.
- Google Chrome or Chromium for the browser phase. Set `CHROME_PATH` when it is not in a standard location. `agent-browser` is optional and only used by `sweep.mjs --engine agent`.
- A running copy of the app, and a way to reset and copy its data.
- A project adapter with start commands, roles, routes, flows, invariants, and a data policy.
- Credentials in environment variables. No secret is stored in the repository or the adapter.

## Install

### Into a project

Copy this folder into your agent's skill directory, for example `.agents/skills/r-e2e`, then create the adapter:

```bash
mkdir -p .e2e
cp .agents/skills/r-e2e/templates/PROJECT.md  .e2e/PROJECT.md
cp .agents/skills/r-e2e/templates/routes.json .e2e/routes.json
cp .agents/skills/r-e2e/templates/run.json    .e2e/run.json
cp .agents/skills/r-e2e/templates/freeze.json .e2e/freeze.json
```

Or scaffold the whole adapter at once — existing files are skipped, never overwritten, unless `--force` is passed:

```bash
node scripts/init.mjs
```

Fill the adapter with names of environment variables, never values. Then export the credentials the adapter names:

```bash
export E2E_USER="test-user"
export E2E_PASS="test-password"
export E2E_BASE_URL="http://127.0.0.1:3000"
```

### Globally

```bash
node scripts/install-global.mjs --force
```

The default target is `~/.agents/skills/r-e2e`. Use `--dir` to choose another directory. Git metadata, `node_modules`, `tmp`, and build output are not copied.

## Quick start

### 1. Freeze the tree

```bash
node .agents/skills/r-e2e/scripts/freeze.mjs \
  --root . --config .e2e/freeze.json --out tmp/e2e/freeze.json
```

The manifest records a sha256 per source file, one tree hash, and the git HEAD. At the end of the run, comparing the current tree with it proves the evidence was not captured while the tree moved. `--compare` reads the previous manifest before the new one is written, so comparing against the default out path still compares with the freeze that was taken. The gallery check also runs standalone against the saved manifest, without rewriting it:

```bash
node .agents/skills/r-e2e/scripts/check-gallery.mjs \
  --freeze tmp/e2e/freeze.json --shots docs/screenshots/run-01 \
  --json tmp/e2e/gallery.json
```

### 2. Run the ordered pass

`run.mjs` executes `.e2e/run.json`: freeze, typecheck, build, seed a copy, start the copy, run the matrix and probes, scan. It stops at the first failure, starts and stops background servers, reads evidence files, checks `expect` values, and writes a manifest.

```bash
node .agents/skills/r-e2e/scripts/run.mjs --config .e2e/run.json
node .agents/skills/r-e2e/scripts/run.mjs --config .e2e/run.json --list
node .agents/skills/r-e2e/scripts/run.mjs --config .e2e/run.json --only typecheck,api-matrix
```

### 3. Run the gates the adapter needs

```bash
# browser sweep: signed in, signed out, phone, touch
node .agents/skills/r-e2e/scripts/sweep.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --out tmp/shots/sweep.json --shots tmp/shots --sign-in
node .agents/skills/r-e2e/scripts/sweep.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes-public.json --out tmp/shots/sweep-public.json --shots tmp/shots-public
node .agents/skills/r-e2e/scripts/sweep.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes-mobile.json --viewport 390x844 --touch --sign-in \
  --out tmp/shots/sweep-mobile.json --shots tmp/shots-mobile

# Each route records same-origin Fetch/XHR by default. For a separately hosted
# API, add its exact origin(s) to top-level apiOrigins in .e2e/routes.json.
# Only allowlisted origins are captured in routes[].network.apiRequests
# (method, path, status, type, queryKeys, bodyKeys, headerNames, correlationId).
# Submitted values and query strings are omitted. Reconcile with matrix/OpenAPI;
# this does not prove unvisited UI actions or endpoints were covered.
# Add route.requiredSelectors for product-critical controls/content that must
# render on that screen; missing selectors fail the browser sweep.
node .agents/skills/r-e2e/scripts/check-ui-api.mjs \
  --ui tmp/shots/sweep.json --matrix tmp/e2e/hasil.json \
  --contract .e2e/ui-api-coverage.json --spec openapi.json \
  --out tmp/e2e/ui-api-coverage.json

# Propose review-only candidates from implemented but unmapped API operations
# unmapped configured UI routes, and conventional CRUD siblings. These are not
# confirmed product defects.
node .agents/skills/r-e2e/scripts/discover-capability-candidates.mjs \
  --inventory .e2e/product-capabilities.json \
  --api tmp/e2e/ui-api-coverage.json \
  --routes .e2e/routes.json \
  --out tmp/e2e/capability-candidates.json

# every route as every role
node .agents/skills/r-e2e/scripts/permission-matrix.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --roles admin,operator,anonymous \
  --out tmp/e2e/permissions.json

# Compare source-backed product actions (including expected CRUD) with evidence.
node .agents/skills/r-e2e/scripts/check-capabilities.mjs \
  --inventory .e2e/product-capabilities.json \
  --ui tmp/shots/sweep.json --matrix tmp/e2e/hasil.json \
  --api tmp/e2e/ui-api-coverage.json \
  --permissions tmp/e2e/permissions.json \
  --out tmp/e2e/capability-gaps.json

# response shapes with enough samples to see nullability
node .agents/skills/r-e2e/scripts/snapshot-shape.mjs --manifest .e2e/shapes.json \
  --out tmp/e2e/shapes.json --samples 5
node .agents/skills/r-e2e/scripts/snapshot-shape.mjs --manifest .e2e/shapes.json \
  --out tmp/e2e/shapes.json --samples 5 --compare tmp/e2e/shapes-previous.json

# performance and growth
node .agents/skills/r-e2e/scripts/check-budgets.mjs \
  --evidence tmp/e2e/hasil.json --budgets .e2e/budgets.json \
  --min-endpoints 12 --min-samples 15
node .agents/skills/r-e2e/scripts/growth.mjs --config .e2e/growth.json --require-measured
node .agents/skills/r-e2e/scripts/performance-audit.mjs \
  --evidence tmp/e2e/hasil.json --ui tmp/shots/sweep.json \
  --budgets .e2e/budgets.json --scaled tmp/e2e/hasil-scaled.json \
  --out tmp/e2e/performance-audit.json

# screen-level display defects not covered by route reachability alone
node .agents/skills/r-e2e/scripts/ui-audit.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --out tmp/e2e/ui-audit.json --sign-in

# semantic coverage: writeActions, businessRules, probes, performance,
# and requiredSteps are declared in .e2e/coverage.json
node .agents/skills/r-e2e/scripts/check-coverage.mjs \
  --evidence tmp/e2e/hasil.json --coverage .e2e/coverage.json \
  --manifest tmp/e2e/run-manifest.json --flows tmp/e2e/hasil.json.flows.json \
  --json tmp/e2e/coverage-out.json
node .agents/skills/r-e2e/scripts/check-steps.mjs \
  --manifest tmp/e2e/run-manifest.json --require typecheck,build \
  --freeze tmp/e2e/freeze.json --out tmp/e2e/steps.json

# visual diff with live regions masked and the dataset identity checked
node .agents/skills/r-e2e/scripts/visual-diff.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --baseline tmp/shots/previous --sign-in \
  --mask "[data-e2e-volatile]" --data-cmd "node scripts/data-hash.mjs" \
  --out tmp/e2e/visual.json --diff-dir tmp/e2e/diffs

# loading, empty, and error screens forced by request interception
node .agents/skills/r-e2e/scripts/state-audit.mjs \
  --config .e2e/states.json --out tmp/e2e/states.json --sign-in

# accessibility: contrast, focus, reflow, reduced motion
node .agents/skills/r-e2e/scripts/a11y.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --out tmp/e2e/a11y.json --shots tmp/shots/a11y --sign-in

# a probe repeated with the dataset rebuilt between repeats
node .agents/skills/r-e2e/scripts/stability.mjs --repeat 5 \
  --before "node scripts/reset-edge-copy.mjs" \
  --evidence "tmp/stability/run-{i}.json" -- node scripts/e2e-edge.mjs

# security headers and cookie flags on the checked responses
node .agents/skills/r-e2e/scripts/security-headers.mjs \
  --config .e2e/security-headers.json --out tmp/e2e/security-headers.json

# the matrix must not have shrunk: declared areas present, total at baseline
node .agents/skills/r-e2e/scripts/check-coverage.mjs \
  --evidence tmp/e2e/hasil.json --coverage .e2e/coverage.json --json tmp/e2e/coverage-out.json

# database and contract checks
node .agents/skills/r-e2e/scripts/db-integrity.mjs \
  --checks .e2e/db-checks.json --out tmp/e2e/db.json
node .agents/skills/r-e2e/scripts/openapi-check.mjs \
  --spec openapi.json --manifest .e2e/shapes.json --shapes tmp/e2e/shapes.json

# route discovery when the hand-written list is stale
node .agents/skills/r-e2e/scripts/crawl.mjs --base "$E2E_BASE_URL" \
  --start / --max 50 --out .e2e/routes-crawl.json --sign-in \
  --login-config .e2e/routes.json
```

### 4. Build the report

```bash
node .agents/skills/r-e2e/scripts/build-report.mjs \
  --evidence tmp/e2e/hasil.json \
  --sweep tmp/shots/sweep.json \
  --scenario .e2e/report.json \
  --ledger .e2e/known-issues.md \
  --freeze tmp/e2e/freeze.json \
  --screenshots docs/screenshots/run-01 \
  --out-md docs/e2e-report-01.md \
  --out-html docs/e2e-report-01.html \
  --pdf docs/e2e-report-01.pdf
```

The builder refuses a missing screenshot, a gallery older than the freeze, a finding that is absent from the ledger or whose status disagrees, and a PDF with no embedded images. It renders the PDF itself with headless Chrome.

### 5. Check the tool and the tree before publishing

```bash
node .agents/skills/r-e2e/scripts/selftest.mjs
node .agents/skills/r-e2e/scripts/scan-sensitive.mjs . --allow .e2e/scan-allow.json
```

`selftest.mjs` ends by running the canary fixtures: a small app with a changed field type, a budget breach, a secret, a moved tree, a scaling breach, a ledger mismatch, an unnamed control, low contrast, and 320px overflow. Each gate must fail on its own defect. A green gate on a broken fixture is the bug.

## The browser engine

`scripts/lib/browser.mjs` launches Chrome and drives one page target over the DevTools protocol. There is no daemon to lose its target between commands, and no `agent-browser` requirement.

- `emulate({ width, height, touch, timezone, locale, colorScheme, reducedMotion, fixedTimeMs })` controls the conditions.
- `goto`, `evaluate`, `screenshot`, `signIn`, `redact`, `rects`, and `intercept` cover the common probe needs.
- Screenshots are written to absolute paths.
- `resolveBase` swaps `localhost` and `127.0.0.1` once and warns when the server answers only one of them.
- `touchExclude` names keyboard-only controls (a skip link) that are not touch targets; the sweep scrolls each candidate into view before sampling.
- `sweep.mjs --engine agent` keeps the old agent-browser path for a project that cannot launch Chrome directly. Do not mix engines in one evidence set.

## Run order

1. Freeze the tree and take a baseline.
2. Run the matrix on the main dataset and record the entity ids.
3. Do the browser pass on the main dataset.
4. Run the matrix again on a freshly seeded copy. This is the 0 FAIL gate. A block that passes on used data and fails on a fresh copy is a harness defect, not a product defect.
5. Run destructive probes on a second copy.
6. Measure performance after the screenshots, then measure the amplified copy and project the budget.
7. Write the report, sync it with the defect ledger, scan it, and export the PDF.

Screenshots, the final green run, and destructive probes use three different data states. Mixing them produces a report that is either wrong or unsafe to publish.

## Evidence, not adjectives

A check passes only when a command or a measured value produced it. A fix is done only when the failing case is green on a fresh copy and the full matrix is 0 FAIL. The report states what was not verified, including visual judgement when the model cannot see images.

## Safety

- Secrets are read from `E2E_*` environment variables.
- Use synthetic data for screenshots, or redact names, emails, phones, identity numbers, and tokens with an opaque block.
- Never commit `.env`, a database copy, a dump, a HAR file, or a screenshot of real people.
- The scanner reports the file and line, never the matched value. A legitimate literal, such as a seeder that creates the documented demo accounts, is exempted in `.e2e/scan-allow.json` with a written `reason`. A rule without a reason is ignored.
- If a secret was ever committed, rotate it first. Deleting the file does not remove it from history.

## Continuous integration

`.github/workflows/verify.yml` runs on every push and pull request with Node 22:

1. syntax-check every script and fixture,
2. run `selftest.mjs`, including the canary gates,
3. run the scanner, with the project allowlist when one exists.

Browser canaries are skipped, not passed, when Chrome is unavailable.

The semantic coverage template requires complete feature journeys as well as create/edit/delete for tenant, product,
order, plan, user, and announcement; webhook simulation; impersonation
execution; billing, commission, payout, refund, AI token quota, subscription
provisioning, webhook signature, and Midtrans rules; invariant, race,
rate-limit, and destructive probes; 12 performance endpoints with 15 samples;
and a passing production build. `suite.feature`, `suite.action`, `suite.rule`,
and `suite.probe` attach machine-checked tags. Tune names and counts to the product, but do not
replace missing evidence with prose. Performance must include the same
benchmarks on an amplified disposable dataset at least 10x the baseline row
count. Record the count in the matrix with
`createSuite({ dataset: { label: "seeded-10x", rows: 12000 } })`; staging data
as-is and a five-sample p95 are insufficient evidence.

## Layout

```
SKILL.md                 the method the agent follows
references/
  method.md              matrix design, triage, probes, invariants, performance, freeze, growth
  domains.md             extra probes for auth, money, jobs, files, real-time, and more
  browser.md             Chrome engine, emulation, sweeps, masks, touch, screenshots
  security.md            personal data, redaction, scanner allowlist, publication checklist
  report.md              report structure, severity, evidence style, ledger and PDF gates
templates/
  PROJECT.md             project adapter to fill
  run.json               ordered pass with servers, evidence, and expectations
  freeze.json            what the evidence must cover
  routes.json            route list for the sweep
  report.md              report skeleton
  states.json            loading, empty, and error cases
  shapes.json            response-shape manifest
  budgets.json           performance thresholds
  growth.json            base and amplified measurement
  scan-allow.json        documented scanner exemptions
  db-checks.json         database integrity checks
  security-headers.json  required response headers and cookie flags
  coverage.json          per-area minimums and the baseline total
  product-capabilities.json source-backed expected actions for UI/API gap analysis
  ui-api-coverage.json   observed UI requests bound to API matrix assertions
fixtures/canary/         a tiny app with known defects; proves every gate fails
scripts/
  lib/browser.mjs        Chrome launch, CDP page session, emulation, interception
  lib/png.mjs            PNG decode, masked diff, auto-mask tiles, encode
  lib/runner.mjs         HTTP client, assertions, polling, retry, GraphQL, benchmark, flow journal
  lib/agent.mjs          legacy agent-browser wrapper (sweep --engine agent)
  lib/shape.mjs          response-shape recorder and comparator
  lib/openapi.mjs        minimal OpenAPI shape validator
  sweep.mjs              route sweep with accessibility, touch, and baseline gates
  check-ui-api.mjs       observed UI requests, expected statuses, and matrix assertions
  check-capabilities.mjs source-backed product capability gap report
  discover-capability-candidates.mjs review-only hints for unmapped/CRUD-sibling operations
  permission-matrix.mjs  every route as every role
  snapshot-shape.mjs     record and compare shapes with multi-sample nullability
  visual-diff.mjs        masked pixel diff with a dataset-identity guard
  state-audit.mjs        loading, empty, and error states via Fetch interception
  a11y.mjs               contrast, focus order, 320px reflow, reduced motion
  freeze.mjs             tree hash, git HEAD, stale screenshot check
  check-gallery.mjs      gallery newer than the freeze, recursive, non-empty
  run.mjs                ordered pass with background servers and a manifest
  stability.mjs          repeat a command, optional reset hooks, flaky report
  growth.mjs             base vs amplified measurement and budget projection
  crawl.mjs              discover same-origin routes
  compare-runs.mjs       fail on a check, route, or performance regression
  check-budgets.mjs      enforce per-endpoint p95 and max budgets
  performance-audit.mjs rank endpoint/UI latency signals and suggest investigations
  check-steps.mjs        require steps to run and pass after the freeze
  ui-audit.mjs           detect common rendered display defects and failed assets
  db-integrity.mjs       trusted database checks from the adapter
  openapi-check.mjs      validate shapes against an OpenAPI document
  webhook-capture.mjs    receive and inspect an outgoing webhook
  smtp-capture.mjs       receive outgoing email with a local SMTP sink
  security-headers.mjs   CSP, clickjacking, nosniff, HSTS, cookie flags
  check-coverage.mjs     declared areas present, total not below baseline
  init.mjs               scaffold .e2e/ from templates, never overwriting
  build-report.mjs       Markdown, HTML, and PDF with ledger and provenance gates
  scan-sensitive.mjs     secret, personal-data, and absolute-path scanner
  selftest.mjs           dependency-free test of the helpers and canary gates
  install-global.mjs     copy the skill into ~/.agents/skills/r-e2e
```

## Versioning

Releases are semver tags. `1.5.0` replaced the browser daemon with the Chrome DevTools engine, added the ordered pass, freeze, accessibility and growth gates, made the state audit use request interception, added visual masks and dataset identity, gave the scanner a reasoned allowlist, made the report builder enforce the ledger and render the PDF, and added the canary fixtures. `1.5.1` is this README, `touchExclude` for keyboard-only controls, background server logs written straight to disk, and the removal of the retired proxy helper. `1.6.0` turns the documented pagination, concurrency, invariant, and real-time probes into runner helpers (`collectPages`, `concurrent`, `suite.invariant`, `collectSse`, `collectWs`), adds the `security-headers.mjs` gate for response headers and cookie flags, and adds `init.mjs` to scaffold the adapter without overwriting hand-edited files. `1.7.0` adds `check-coverage.mjs`: the coverage file SKILL.md always required is now a runnable gate, so a matrix that shrank below its baseline or lost an area fails even when every remaining check passes. `1.8.0` fixes freeze provenance (the compared manifest is now read before it is overwritten, shots are checked against the earlier freeze recursively, and an empty gallery fails) and adds `check-gallery.mjs` as a standalone CI gate against the saved manifest. `1.8.1` fixes a hang the 1.6.0 self-test introduced: the fixture's upgraded WebSocket socket was never closed server-side, so the process printed all passes and never exited (CI sat in the self-test step indefinitely); the socket is now consumed and destroyed, async spawns in the self-test carry a timeout, and `security-headers.mjs` asks for `connection: close`. `1.9.0` adds tagged semantic coverage for entity writes, business rules, and destructive/boundary probes; minimum endpoint and sample gates plus measured amplified-dataset enforcement; a required-step gate that rejects skipped or pre-freeze builds; and a browser-based display audit for clipped/covered UI, broken assets, stuck loading, and runtime failures. `1.10.0` adds UI-to-API reconciliation, explicit valid/invalid/boundary checks for OpenAPI parameters, required UI selectors, and source-backed product capability gap analysis across UI routes, endpoint evidence, matrix assertions, and role permissions. `1.11.0` adds a performance audit that ranks endpoint and UI navigation latency, flags tail variance/budget/growth anomalies, and provides evidence-based investigation leads without claiming root cause. `1.12.0` adds an atomic incremental journal for critical user-flow steps; coverage now detects flows that are missing, failed, out of order, or still running after interruption. `1.13.0` adds modular capability gap reporting grouped by module and validates module/route/capability membership. `1.14.0` adds privacy-safe UI request field-name correlation, resource timing/bundle evidence, cooperative flow timeouts with stale-journal detection, cross-service correlation IDs, and review-only capability discovery from API evidence. The changelog lives in the release notes; the method lives in `SKILL.md`.

## License

MIT. See `LICENSE`.
