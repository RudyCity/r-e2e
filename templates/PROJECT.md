# Project adapter

Fill this file for each repository. The skill reads it before running anything. It is project-local, so it may live in `.e2e/PROJECT.md` and it is never part of the reusable skill.

Do not write a real password, token, or cookie in this file. Write the **name** of the environment variable that holds it.

## Identity

- Product:
- Owner:
- Stack:
- Repository:
- Report language:
- Report timezone:

## Run

- Install:
- Typecheck:
- Build:
- Start API:
- Start web:
- API base URL:
- Web base URL:
- Health endpoint:
- Existing smoke test:
- Ordered pass config: `.e2e/run.json`
- Browser engine: Chrome via DevTools protocol (Node 22+); set `CHROME_PATH` when it is not in a standard place

If the dev server binds a single address family, say which (`127.0.0.1` or `::1`); the probes swap `localhost` and `127.0.0.1` once and warn, but a server that answers only one of them is still a flaky test.

## Dataset

- Baseline reset command:
- Seed description and row counts:
- Copy command:
- Copy destination and port:
- Largest realistic dataset for performance:
- How to verify a copy is complete (one known row count):

## Roles

| Role | Environment variables | What it may do | What it must not do |
| --- | --- | --- | --- |
| anonymous | none | | |
| user | `E2E_USER`, `E2E_PASS` | | |
| admin | `E2E_ADMIN_USER`, `E2E_ADMIN_PASS` | | |

Never put the values here. If a role is created by the test, say how and which throwaway name it uses. The role defaults and per-route overrides live in the `roles` and `access` blocks of `.e2e/routes.json`; the matrix uses the same environment variable names.

## Routes

- Routes file: `.e2e/routes.json`
- Admin routes:
- Public routes:
- Phone width: 390x844
- Desktop width: 1440x900

## Critical flows

List the journeys the product exists for, in the order a user performs them. For each one, name the final, published state.

1.
2.
3.

## Invariants

The numbers that must always add up or the permissions that must always hold.

- Example: sum of line items equals the order total.
- Example: one vote per voter per section.
- Example: a role cannot read another role's private records.

## Personal data

- Fields that must never appear in a published screenshot:
- Fields that may appear only as a masked value:
- Is the screenshot dataset synthetic, copied, or redacted?
- Where the redaction is documented:

## Performance

- Endpoints to benchmark:
- Budget p95:
- Maximum acceptable projection at 10x data:
- Known heavy pages or bundles:

## Artifacts

- Freeze manifest: `tmp/e2e/freeze.json`
- Ordered pass manifest: `tmp/e2e/run-manifest.json`
- Evidence file: `tmp/e2e/hasil.json`
- Shape manifest: `.e2e/shapes.json`
- Shape baseline: `tmp/e2e/shapes-baseline.json`
- Budgets: `.e2e/budgets.json`
- Growth config: `.e2e/growth.json`
- State audit: `.e2e/states.json`
- Accessibility: `tmp/e2e/a11y.json`
- Database checks: `.e2e/db-checks.json`
- Security headers: `.e2e/security-headers.json`, evidence `tmp/e2e/security-headers.json`
- OpenAPI document: `openapi.json`, when the project publishes one
- Visual baseline: the screenshot directory of the previous sweep, with its `.r-e2e-visual.json`
- Permission matrix: `tmp/e2e/permissions.json`
- Screenshot directory: `tmp/shots`
- Final gallery: `docs/screenshots/<run>/`
- Report: `docs/e2e-report-<date>.md`, `.html`, `.pdf`
- Report scenario: `.e2e/report.json`
- Defect ledger: `.e2e/known-issues.md`
- Scanner allowlist: `.e2e/scan-allow.json`, with a reason per entry
- Coverage map: `.e2e/coverage.md`; coverage gate: `.e2e/coverage.json` (per-area minimums + baseline total), evidence `tmp/e2e/coverage-out.json`

## Notes

Anything a new engineer would otherwise guess: feature flags, a background worker, a mail catcher, a payment sandbox, a known flaky test.
