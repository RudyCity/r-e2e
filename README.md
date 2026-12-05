# r-e2e

Universal end-to-end verification for a running web app, packaged as an agent skill.

`r-e2e` is not a test runner for one product. It is a method plus a small set of dependency-free helpers that make an agent produce a defensible release report: an API matrix, destructive probes on database copies, a browser and phone sweep with screenshots, a performance pass, and a written report with fixed and open findings.

The product-specific knowledge lives in one adapter file, `.e2e/PROJECT.md`, so the same skill works on the next repository.

## What it expects

- A running copy of the app and a way to reset and copy its data.
- A project adapter with start commands, roles, routes, flows, invariants, and a data policy.
- Node 20 or later for the helpers. `agent-browser` on `PATH` for the browser sweep.
- Credentials in environment variables. No secret is stored in the repository or the adapter.

## Quick start

1. Copy this folder into your agent's skill directory, for example `.agents/skills/r-e2e`.
2. Create the project adapter:

   ```bash
   mkdir -p .e2e
   cp .agents/skills/r-e2e/templates/PROJECT.md .e2e/PROJECT.md
   cp .agents/skills/r-e2e/templates/routes.json .e2e/routes.json
   ```

3. Fill `.e2e/PROJECT.md` and `.e2e/routes.json`. Keep variable names in the adapter, never values.
4. Put credentials in the environment:

   ```bash
   export E2E_USER="test-user"
   export E2E_PASS="test-password"
   export E2E_BASE_URL="http://127.0.0.1:3000"
   ```

5. Copy the skill's `scripts/` folder into the project, or run the example from the skill checkout. Then replace the TODO blocks in `example-matrix.mjs` with the real lifecycle and run it.
6. Run the browser sweep. It starts signed out unless `--keep-session` is passed; use `--sign-in` for the authenticated set:

   ```bash
   node .agents/skills/r-e2e/scripts/sweep.mjs \
     --base "$E2E_BASE_URL" \
     --routes .e2e/routes.json \
     --out tmp/shots/sweep.json \
     --shots tmp/shots \
     --sign-in \
     --baseline tmp/shots/sweep-previous.json
   ```

7. Compare two runs and fail on a regression:

   ```bash
   node .agents/skills/r-e2e/scripts/compare-runs.mjs \
     --before tmp/e2e/before.json \
     --after tmp/e2e/after.json \
     --tolerance 25
   ```

8. Check every route as every role:

   ```bash
   node .agents/skills/r-e2e/scripts/permission-matrix.mjs \
     --base "$E2E_BASE_URL" \
     --routes .e2e/routes.json \
     --roles admin,operator,anonymous \
     --out tmp/e2e/permissions.json
   ```

9. Snapshot response shapes and compare them between releases:

   ```bash
   node .agents/skills/r-e2e/scripts/snapshot-shape.mjs \
     --manifest .e2e/shapes.json \
     --out tmp/e2e/shapes.json

   node .agents/skills/r-e2e/scripts/snapshot-shape.mjs \
     --manifest .e2e/shapes.json \
     --out tmp/e2e/shapes.json \
     --compare tmp/e2e/shapes-before.json
   ```

10. Enforce performance budgets:

    ```bash
    node .agents/skills/r-e2e/scripts/check-budgets.mjs \
      --evidence tmp/e2e/hasil.json \
      --budgets .e2e/budgets.json
    ```

11. Build the report from the evidence:

   ```bash
   node .agents/skills/r-e2e/scripts/build-report.mjs \
     --evidence tmp/e2e/hasil.json \
     --sweep tmp/shots/sweep.json \
     --scenario .e2e/report.json \
     --screenshots docs/screenshots/run-01 \
     --out-md docs/e2e-report-01.md \
     --out-html docs/e2e-report-01.html
   ```

12. Before publishing a report or a repository, scan the tree and run the helper self-test:

   ```bash
   node .agents/skills/r-e2e/scripts/selftest.mjs
   node .agents/skills/r-e2e/scripts/scan-sensitive.mjs .
   ```

## Layout

```
SKILL.md                 the method the agent follows
references/
  method.md              matrix design, triage, probes, invariants, performance
  domains.md             extra probes for auth, money, jobs, files, real-time, and more
  browser.md             agent-browser, sweeps, multi-role flows, touch targets
  security.md            personal data, redaction, pre-publication checklist
  report.md              report structure, severity, evidence style
templates/
  PROJECT.md             project adapter to fill
  routes.json            route list for the sweep
  report.md              report skeleton
scripts/
  lib/runner.mjs         HTTP client, assertions, polling, retry, GraphQL, benchmark
  lib/agent.mjs          shared agent-browser wrapper
  lib/shape.mjs          response-shape recorder and comparator
  example-matrix.mjs     minimal harness to copy
  sweep.mjs              browser sweep with accessibility, network, and baseline gates
  permission-matrix.mjs  run every route as every role and compare with expectations
  snapshot-shape.mjs     record and compare API response shapes
  compare-runs.mjs       fail on a check, route, or performance regression
  check-budgets.mjs      enforce per-endpoint p95 and max budgets
  build-report.mjs       Markdown and print-ready HTML from evidence
  scan-sensitive.mjs     secret, personal-data, and absolute-path scanner
  selftest.mjs           dependency-free test of the helpers
```

## The run order that matters

1. Freeze the tree and take a baseline.
2. Run the matrix against the main dataset and record the ids.
3. Do the browser pass on the main dataset.
4. Run the matrix again on a fresh copy. This is the 0 FAIL gate.
5. Run destructive probes on a second copy.
6. Measure performance after the screenshots.
7. Write the report and scan it for personal data and secrets.

Screenshots, the final green run, and destructive probes use three different data states. Mixing them produces a report that is either wrong or unsafe to publish.

## Evidence, not adjectives

A check passes only when a command or a measured DOM value produced it. A fix is done only when the failing case is green on a fresh copy and the full matrix is 0 FAIL. The report states what was not verified, including visual judgement when the model cannot see images.

## Security

- Secrets are read from `E2E_*` environment variables.
- Use synthetic data for screenshots, or redact names, emails, phones, identity numbers, and tokens with an opaque block.
- Never commit `.env`, a database copy, a dump, a HAR file, or a screenshot of real people.
- Run `scan-sensitive.mjs` before the first public commit and before exporting a PDF.
- If a secret was ever committed, rotate it. Deleting the file does not remove it from history.

## Requirements

- Node 20+ for `scripts/*.mjs`.
- `agent-browser` for the browser phase.
- Any database; copy recipes for SQLite, PostgreSQL, and MySQL are in `references/method.md`.

## License

MIT. See `LICENSE`.
