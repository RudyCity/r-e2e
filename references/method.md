# Method: from an empty state to a defended result

This file is the working detail behind `SKILL.md`. Read it before writing the matrix or the probes.

## 1. Inventory before tests

Write down, in the project adapter:

- every entity and its create, read, update, delete operations,
- the state machine of the main entity, including every refusal and every terminal state,
- every role and what it may and may not do,
- the public or signed-out surface,
- the invariants that must always hold: money, stock, quota, vote counts, ownership, uniqueness,
- the integrations that can fail: upload, import, export, email, payment, webhook.

A feature that is not in this list will not be tested, and the report will overstate coverage.

## 2. Shape of a matrix run

One run should walk the whole lifecycle in a fixed order, because later checks depend on earlier ids:

1. health and anonymous access,
2. one failed login and one successful login per role,
3. each role's forbidden actions,
4. create, read, update, delete per entity, with validation and conflict cases,
5. the main state machine, from draft to the final published state,
6. the public surface and its limits,
7. invariants and audit,
8. edge cases: pagination, filters, sorting, upload, export, idempotency, timestamps.

Rules for each check:

- The label states the behaviour, not the endpoint: "operator cannot create an event", not "POST /events".
- The expected status and the expected body field are both asserted. A 200 with the wrong state is still a failure.
- A failure prints the status and a truncated body. A pass prints nothing else.
- Keep ids and tokens in a typed context object so a failure does not cascade silently into ten unrelated checks.
- Never depend on wall-clock time if a deterministic alternative exists. When a timeout is the subject, make the wait explicit.
- A check that only proves the server answered is not a check. It must prove a state or an invariant.

## 3. Failure triage

When a check fails, decide in this order:

1. **Wrong expectation.** The API returns a better or different contract than the harness assumed.
2. **State leak.** An earlier area failed and the current area is running against a missing id, a stale token, or a 422 cascade.
3. **Product defect.** The harness expectation is right, the state is clean, and the product still does the wrong thing.

Fix the first two before calling the third. Re-run from a fresh baseline for anything that needs a clean state.

## 4. Destructive and boundary probes

Every probe is written as an expected outcome before it runs.

| Probe | What it proves |
| --- | --- |
| Two concurrent writes that should be exclusive | uniqueness, guard clauses, or a transaction boundary |
| Two concurrent directs or assignments | one winner, one conflict, no lost update |
| Double submit of the same action | idempotency or a conflict, never two effects |
| Forced delete of a parent with children | foreign-key policy and the force path |
| A state transition after a freeze, seal, or close | terminal states are honoured everywhere |
| A rate limit with a changed header | the limit is keyed on something the client cannot choose |
| A second identity behind the same address | two users do not share one failure counter |
| A token replayed after rotation or revoke | invalidation is real |
| Pagination after a write | stable ordering and no duplicate or skipped row |

Run all of them on a copy. A probe that damages the screenshot dataset invalidates the report.

## 5. Copies

For SQLite:

```bash
# stop the writer, remove the destination, copy, then verify a row count
bun run scripts/copy-db.ts tmp/verify.db
```

For PostgreSQL:

```bash
pg_dump --no-owner --no-privileges "$DATABASE_URL" > tmp/verify.sql
createdb "$VERIFY_DB"
psql "$VERIFY_DB" < tmp/verify.sql
```

For MySQL:

```bash
mysqldump --single-transaction --no-tablespaces "$DB" > tmp/verify.sql
mysql "$VERIFY_DB" < tmp/verify.sql
```

After any copy, query one known row count and compare it with the source. A copy tool that writes into an existing file can fail silently, and the next test then runs against stale data.

## 6. Performance

- Warm up once, then take at least 15 sequential samples per endpoint. Concurrent loops measure queueing, not the endpoint.
- Record median, p95, and max. Keep the raw samples in the evidence file.
- Compare the same endpoint on the small scenario and the largest realistic dataset. Growth is the finding, not the absolute number.
- Look for one query per row, a whole-table read into application memory, a correlated subquery over a growing table, or a payload that ships fields the screen does not use.
- Measure the amplified dataset when you can, then run `growth.mjs` on both evidence files: the observed ratio is stronger than a projection. Without it, project at 10x and label the row `projected`.
- Record bundle sizes from the build output and note any lazy chunk that is unusually large.

Default budgets are in `SKILL.md`. The project adapter may tighten them. If a budget is exceeded, report it even when the feature works.

## 7. Evidence file

A minimal shape that a later tool can read:

```json
{
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "base": "http://127.0.0.1:3000",
  "totals": { "checks": 120, "passed": 120, "failed": 0 },
  "areas": [{ "area": "auth", "pass": 12, "total": 12 }],
  "checks": [{ "area": "auth", "label": "wrong password is rejected", "pass": true }],
  "performance": {
    "list 200 rows": { "medianMs": 12.4, "p95Ms": 18.1, "maxMs": 25.0, "samples": 15 }
  }
}
```

Store request bodies only when they contain no secret. Store response bodies truncated and redacted.

## 8. Defect categories worth looking for

These recur across stacks and are easy to miss when the happy path is green:

- authorization checked in the router but not on the nested action,
- a role boundary tested on one endpoint but not on export or bulk actions,
- a state flag that blocks the button but not the API,
- a filter that changes the count but not the pagination,
- a copy of a record that keeps a unique field,
- a timestamp stored in local time and read as UTC,
- a retry that creates a second row,
- a soft delete that still appears in the public list,
- a secret returned in a debug field or an error message,
- a rate limit keyed on a client-controlled header,
- a public endpoint that leaks a name, a count, or an identity.

If the invariant is money, votes, or stock, assert that the sum of the parts equals the whole after every mutation.

## 9. State audit

A screen that only works with data is not finished. Force each state inside the page through the DevTools Fetch domain; no proxy process and no real data are needed:

- empty: a successful response with no rows,
- loading: a delayed response, checked before it resolves,
- error: a 4xx, 5xx, or network failure,
- for each state, assert the visible text or the skeleton selector and the next action.

The interception replaces only the matching API response; every other request continues to the real server. Run the audit with the same role as the screen. A page that renders a blank list without a heading or a retry is a finding.

## 10. Stability

A race that fails once in fifty runs is still a release risk. Repeat a probe and compare each check:

- stable pass,
- stable fail,
- flaky, meaning it both passed and failed.

A destructive suite needs its dataset rebuilt between repeats: pass `--before "reset command"` (and optionally `--after`). A failing reset hook fails the stability run; a suite that silently keeps state from the previous repeat proves nothing.

One flip is a finding. Keep the evidence per run and the aggregate. Rerun a flaky check with more repeats before deciding whether it is the product or the harness.

## 11. Database integrity

The API can hide a broken row. Run trusted checks on the copy:

- orphan children,
- duplicate unique keys,
- a counter below zero,
- a stored total that no longer equals its parts,
- a soft-deleted row still counted.

The command comes from the adapter. Review it before execution and run it on the copy, never on production.

## 12. OpenAPI

When the project publishes a spec, validate the recorded response shape against it:

- required fields,
- property types,
- array item shape,
- nullability,
- fields not allowed by the schema.

This is a shape check, not a value check. Use the API matrix for values and the OpenAPI check for the contract.

## 13. Contract shapes

A value change is normal; a structure change is a contract change. Snapshot the shape of the important responses with `snapshot-shape.mjs`:

- object keys and their types,
- array item shape, merged across items,
- nullability,
- nested objects.

Compare against the previous snapshot. A removed key or a changed type is breaking. A new key is an addition and is reported, not failed. Nullability needs care: one response can hide that a field is sometimes null, so take several samples (`--samples 5`). When the newer snapshot used more samples than the baseline, a newly nullable field is reported as WIDENED, not BREAKING; `--strict-nullable` keeps the old rule. Record the sample count in the snapshot so the next run can tell the difference between a contract change and a better sample.

This catches the failure that a value assertion misses: the API returns 200, the screen still renders, and a field the client reads is gone.

## 13b. Freeze and provenance

Before the first command, hash the tree:

```bash
node scripts/freeze.mjs --root . --config .e2e/freeze.json --out tmp/e2e/freeze.json
```

The manifest records a sha256 per source file, one tree hash, and the git HEAD when there is a checkout. Two uses:

- After the run, compare the current tree with the manifest. A different hash means the evidence was captured while the tree moved, which invalidates the run. With `--compare`, the previous manifest is read before the new one is written — comparing against the default out path must not read back the file this run just produced, or every tree would compare equal to itself.
- Check the gallery against the manifest: a screenshot older than the freeze does not describe the frozen tree. The report builder refuses that gallery unless the adapter says otherwise. The same check runs standalone with `check-gallery.mjs`, which reads the saved manifest without rewriting it, searches the gallery recursively, and fails an empty gallery instead of passing on zero images. `freeze.mjs --shots` checks against the compared freeze when `--compare` is given, not against the verification run.

Data, build output, reports, and screenshots are excluded from the hash; they change during a run by design.

## 14. Permission matrix

A hidden menu is not authorization. Run every route as every role:

- `allow`: the page marker renders at the expected path,
- `deny`: the adapter's denial text appears at the expected path,
- `login`: the address ends at the login path.

Declare a default per role and an override per route. The matrix should be small enough to read and complete enough that a new route without an expectation is visible. Pair it with the API-level forbidden checks in the matrix; the two must agree.

A mismatch is a finding even if the page looks fine for the role you happened to test.

## 15. Budgets

Record median, p95, and max for every benchmarked endpoint. Store `default` and per-endpoint budgets in the adapter, then run `check-budgets.mjs`. A threshold is a decision, not a suggestion: a breach fails the release gate.

Keep the budgets tied to a dataset size. A p95 budget on 200 rows does not apply to 3.000 rows. State the dataset in the budget note or the adapter.

## 16. Security headers

Response headers are part of the contract a browser enforces. Check them on the responses that matter — the page, the login, the public surface — not only on `/`:

```bash
node scripts/security-headers.mjs --config .e2e/security-headers.json \
  --out tmp/e2e/security-headers.json
```

The adapter decides what is required: CSP and any directives it must contain, clickjacking protection, `nosniff`, referrer and permissions policy, HSTS minimum age, forbidden leak headers, and cookie flags (HttpOnly, SameSite, Secure). A missing header fails even when the feature works, because the browser is the only thing that would have enforced it. HSTS and cookie Secure are skipped over plain http and required automatically over https; `SameSite=None` without Secure always fails. See `references/security.md` for the judgement calls.

For the probes behind this section, the runner now carries the helpers the domain playbooks describe: `collectPages` walks a paginated list and names duplicate ids across pages; `concurrent` runs race probes and reports every slot; `suite.invariant` asserts that parts sum to the whole and fails closed on non-numbers; `collectSse` and `collectWs` collect real-time events without a browser.

## 17. Coverage

A skipped block leaves no trace in a list of passes. Declare the floor in `.e2e/coverage.json` — per-area minimums (or exact counts for areas that must not change size) and a baseline total — then run `check-coverage.mjs` against the evidence:

```bash
node scripts/check-coverage.mjs --evidence tmp/e2e/hasil.json \
  --coverage .e2e/coverage.json --json tmp/e2e/coverage-out.json
```

A declared area missing from the evidence, an area below its minimum, an area in the evidence that the coverage file does not declare, a total below the baseline, and area totals that do not add up to the evidence total are all violations. `allowExtraAreas: true` opts out of the undeclared-area rule when the adapter deliberately lets the matrix grow new areas without updating the file first. Raise the baseline deliberately, in the same commit that adds the checks; never lower it to make a shrinking matrix pass.

