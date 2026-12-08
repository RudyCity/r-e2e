# r-e2e

Universal end-to-end verification for a running web app, packaged as an agent skill.

`r-e2e` is not a test runner for one product. It is a method plus a small set of dependency-free helpers that make an agent produce a defensible release report: an API matrix, destructive probes on database copies, a browser and phone sweep with screenshots, a performance pass, and a written report with fixed and open findings.

The product-specific knowledge lives in one adapter file, `.e2e/PROJECT.md`, so the same skill works on the next repository.

## What it expects

- A running copy of the app and a way to reset and copy its data.
- A project adapter with start commands, roles, routes, flows, invariants, and a data policy.
- Node 22 or later. The browser engine launches the installed Chrome over the DevTools protocol, so no `agent-browser` daemon is required. `agent-browser` remains an optional engine for `sweep.mjs --engine agent`.
- Credentials in environment variables. No secret is stored in the repository or the adapter.

## Quick start

1. Copy this folder into your agent's skill directory, for example `.agents/skills/r-e2e`.
2. Create the project adapter:

   ```bash
   mkdir -p .e2e
   cp .agents/skills/r-e2e/templates/PROJECT.md .e2e/PROJECT.md
   cp .agents/skills/r-e2e/templates/routes.json .e2e/routes.json
   cp .agents/skills/r-e2e/templates/run.json .e2e/run.json
   ```

3. Fill `.e2e/PROJECT.md` and `.e2e/routes.json`. Keep variable names in the adapter, never values.
4. Put credentials in the environment:

   ```bash
   export E2E_USER="test-user"
   export E2E_PASS="test-password"
   export E2E_BASE_URL="http://127.0.0.1:3000"
   ```

5. Freeze the tree, so later evidence can be tied to a hash:

   ```bash
   node .agents/skills/r-e2e/scripts/freeze.mjs \
     --root . --config .e2e/freeze.json --out tmp/e2e/freeze.json
   ```

6. Run the whole pass in order, stopping at the first failure:

   ```bash
   node .agents/skills/r-e2e/scripts/run.mjs --config .e2e/run.json
   ```

   `run.mjs` executes each step, starts and stops background servers, reads evidence files, checks `expect` values, and writes `tmp/e2e/run-manifest.json`. Use `--only`, `--from`, `--keep-going`, and `--list` to control it.

The individual gates remain available:

```bash
# browser sweep, signed in and signed out, with touch and timezone control
node .agents/skills/r-e2e/scripts/sweep.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --out tmp/shots/sweep.json --shots tmp/shots --sign-in
node .agents/skills/r-e2e/scripts/sweep.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes-public.json --out tmp/shots/sweep-public.json --shots tmp/shots-public
node .agents/skills/r-e2e/scripts/sweep.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes-mobile.json --out tmp/shots/sweep-mobile.json \
  --shots tmp/shots-mobile --viewport 390x844 --touch --sign-in

# every route as every role
node .agents/skills/r-e2e/scripts/permission-matrix.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --roles admin,operator,anonymous --out tmp/e2e/permissions.json

# response shapes, with enough samples to see a nullable field
node .agents/skills/r-e2e/scripts/snapshot-shape.mjs --manifest .e2e/shapes.json \
  --out tmp/e2e/shapes.json --samples 5
node .agents/skills/r-e2e/scripts/snapshot-shape.mjs --manifest .e2e/shapes.json \
  --out tmp/e2e/shapes.json --samples 5 --compare tmp/e2e/shapes-previous.json

# performance budgets and growth
node .agents/skills/r-e2e/scripts/check-budgets.mjs --evidence tmp/e2e/hasil.json --budgets .e2e/budgets.json
node .agents/skills/r-e2e/scripts/growth.mjs --config .e2e/growth.json

# visual diff against a previous sweep, with live regions masked
node .agents/skills/r-e2e/scripts/visual-diff.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --baseline tmp/shots/previous \
  --out tmp/e2e/visual.json --diff-dir tmp/e2e/diffs --mask "[data-e2e-volatile]" --sign-in

# loading, empty, and error screens forced with request interception
node .agents/skills/r-e2e/scripts/state-audit.mjs \
  --config .e2e/states.json --out tmp/e2e/states.json --sign-in

# accessibility: contrast, keyboard focus, 320px reflow, reduced motion
node .agents/skills/r-e2e/scripts/a11y.mjs --base "$E2E_BASE_URL" \
  --routes .e2e/routes.json --out tmp/e2e/a11y.json --shots tmp/shots/a11y --sign-in

# repeat a probe, resetting the dataset between repeats
node .agents/skills/r-e2e/scripts/stability.mjs --repeat 5 \
  --before "node scripts/reset-copy.mjs" --evidence "tmp/stability/run-{i}.json" -- \
  node scripts/e2e-edge.ts

# database and contract checks
node .agents/skills/r-e2e/scripts/db-integrity.mjs --checks .e2e/db-checks.json --out tmp/e2e/db.json
node .agents/skills/r-e2e/scripts/openapi-check.mjs --spec openapi.json \
  --manifest .e2e/shapes.json --shapes tmp/e2e/shapes.json

# discover routes when the hand-written list is stale
node .agents/skills/r-e2e/scripts/crawl.mjs --base "$E2E_BASE_URL" \
  --start / --max 50 --out .e2e/routes-crawl.json --sign-in --login-config .e2e/routes.json
```

7. Build the report, checking the ledger, the freeze, and the PDF:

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

   The builder fails when a screenshot is missing, a reported finding is absent from the ledger or disagrees with its status, the gallery is older than the freeze, or the PDF has no embedded images.

8. Before publishing a report or a repository:

   ```bash
   node .agents/skills/r-e2e/scripts/selftest.mjs   # includes the canary fixture suite
   node .agents/skills/r-e2e/scripts/scan-sensitive.mjs . --allow .e2e/scan-allow.json
   ```

   An allowlist rule needs `file`, `pattern`, and a written `reason`; a rule without a reason is ignored.

## The run order that matters

1. Freeze the tree and take a baseline (hash, routes, previous evidence).
2. Run the matrix against the main dataset and record the ids.
3. Do the browser pass on the main dataset.
4. Run the matrix again on a freshly seeded copy. This is the 0 FAIL gate. If a check passes on the used dataset and fails on the fresh one, the harness depends on old state; fix the harness before trusting the run.
5. Run destructive probes on a second copy.
6. Measure performance after the screenshots, then project it at the amplified dataset.
7. Write the report, sync it with the defect ledger, scan it, and only then export the PDF.

Screenshots, the final green run, and destructive probes use three different data states. Mixing them produces a report that is either wrong or unsafe to publish.

## Evidence, not adjectives

A check passes only when a command or a measured DOM value produced it. A fix is done only when the failing case is green on a fresh copy and the full matrix is 0 FAIL. The report states what was not verified, including visual judgement when the model cannot see images.

## Security

- Secrets are read from `E2E_*` environment variables.
- Use synthetic data for screenshots, or redact names, emails, phones, identity numbers, and tokens with an opaque block.
- Never commit `.env`, a database copy, a dump, a HAR file, or a screenshot of real people.
- Run `scan-sensitive.mjs` before the first public commit and before exporting a PDF. Exempt a legitimate literal only with a written reason.
- If a secret was ever committed, rotate it. Deleting the file does not remove it from history.

## Requirements

- Node 22+ (`WebSocket`, `fetch`, and top-level await are used by the browser and report helpers).
- Google Chrome or Chromium installed; set `CHROME_PATH` when it is not in a standard location.
- Any database; copy recipes for SQLite, PostgreSQL, and MySQL are in `references/method.md`.

## Layout

```
SKILL.md                 the method the agent follows
references/
  method.md              matrix design, triage, probes, invariants, performance, growth
  domains.md             extra probes for auth, money, jobs, files, real-time, and more
  browser.md             CDP engine, emulation, sweeps, visual masks, touch targets
  security.md            personal data, redaction, pre-publication checklist
  report.md              report structure, severity, evidence style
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
  scan-allow.json        documented exemptions for the secret scanner
  db-checks.json         database integrity checks
fixtures/canary/         a tiny app with known defects; proves every gate fails
scripts/
  lib/browser.mjs        Chrome launch, CDP page session, emulation, interception
  lib/png.mjs            PNG decode, masked diff, encode
  lib/runner.mjs         HTTP client, assertions, polling, retry, GraphQL, benchmark
  lib/agent.mjs          legacy agent-browser wrapper (sweep --engine agent)
  lib/shape.mjs          response-shape recorder and comparator
  lib/openapi.mjs        minimal OpenAPI shape validator
  sweep.mjs              route sweep with accessibility, network, touch, baseline gates
  permission-matrix.mjs  every route as every role
  snapshot-shape.mjs     record and compare shapes, multi-sample nullability
  visual-diff.mjs        masked pixel diff with a dataset-identity guard
  state-audit.mjs        loading, empty, and error states via Fetch interception
  a11y.mjs               contrast, focus order, 320px reflow, reduced motion
  freeze.mjs             tree hash, git HEAD, stale screenshot check
  run.mjs                ordered pass with background servers and a manifest
  stability.mjs          repeat a command, optional dataset reset hooks
  growth.mjs             base vs amplified measurement, budget projection
  crawl.mjs              discover same-origin routes
  compare-runs.mjs       fail on a check, route, or performance regression
  check-budgets.mjs      enforce per-endpoint p95 and max budgets
  db-integrity.mjs       trusted database checks from the adapter
  openapi-check.mjs      validate shapes against an OpenAPI document
  webhook-capture.mjs    receive and inspect an outgoing webhook
  smtp-capture.mjs       receive outgoing email with a local SMTP sink
  build-report.mjs       Markdown, HTML, and PDF with ledger and provenance gates
  scan-sensitive.mjs     secret, personal-data, and absolute-path scanner
  selftest.mjs           dependency-free test of the helpers and the canary gates
  install-global.mjs     copy the skill into ~/.agents/skills/r-e2e
```

## Global install

```bash
node scripts/install-global.mjs --force
```

The default target is `~/.agents/skills/r-e2e`. Use `--dir` to choose another directory. The installer copies the skill without `.git`, `node_modules`, `tmp`, or build output. It refuses to overwrite an existing target unless `--force` is passed.

The project adapter stays local. Each repository still needs its own `.e2e/PROJECT.md`, `.e2e/routes.json`, and `.e2e/run.json`.

## License

MIT. See `LICENSE`.
