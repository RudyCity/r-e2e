# Report structure

The report must let a busy owner decide in 30 seconds, then let an engineer reproduce every claim.

Use `templates/report.md`. Keep the nine sections in order:

1. **Summary.** Checks passed, scope, pages measured, defects fixed, defects open, the one performance finding that matters.
2. **Method.** Commands, dataset, ports, copy paths, browser and viewport, what was not verified. One table is enough.
3. **Scenario.** The data the run created: entities, roles, counts, final state. This is what the screenshots show.
4. **Results per area.** Pass counts per feature area, plus the total. A lower total than the baseline means a block was skipped.
5. **Findings.** Fixed and open, each with symptom, evidence, cause (file and line), fix, verification.
6. **Performance.** Median, p95, max, dataset size, and growth risks. State the projection assumption.
7. **Screenshots.** The gallery, each with a one-line caption. Link the directory.
8. **Final verification.** Typecheck, build, matrix, probes, browser, and the exact result of each.
9. **Priority recommendations.** What to do before release, then what to improve next. Do not repeat the findings table.

## Evidence style

- A finding starts with the observed behaviour and the number: "check-in after seal returned 200 and moved the record to pending".
- Then the command or request that produced it.
- Then the cause with `path:line`.
- Then the fix and the command that proves it.
- Never write "could fail" or "might leak". Prove it or leave it out.

## Severity

| Level | Test |
| --- | --- |
| High | blocks the main journey, corrupts an invariant, exposes personal data, or lets a role do another role's action |
| Medium | a wrong state, a dead end, a wrong number, a broken permission, or a race that produces a second effect |
| Low | misleading copy, a small accessibility gap, a label that contradicts the metric, a cosmetic state |

A high finding is fixed before release. A medium finding is fixed or explicitly accepted by the owner with a date. A low finding may ship with a note.

## Performance writing

- Give the dataset size with every number. A 5 ms query on 200 rows and a 5 ms query on 3,000 rows are different claims.
- Report median and p95, not an average.
- Say whether samples were sequential. A concurrent benchmark measures queueing.
- For growth, show the projection and the assumption: "reads the whole table; at 10x rows the cost is expected to grow linearly to about 150 ms".
- A budget breach is a finding even when the feature is correct.

## Language and time

- Use the language the owner uses. Do not mix two languages in one report.
- Use one timezone consistently. State it at the top.
- Store timestamps in UTC and present them in the owner's timezone.
- Avoid em dashes, marketing adjectives, and exclamation marks in a technical report.

## Images

Every image must exist and be reachable from the report file. The builder checks this before writing:

1. every referenced image exists and is not empty,
2. the count matches the gallery directory,
3. the gallery is not older than the freeze,
4. the PDF embeds the gallery images, not only the text,
5. personal data is redacted before the file is published.

## Building it

`scripts/build-report.mjs` turns the evidence files plus an optional scenario file into Markdown, print-ready HTML, and a PDF. The scenario supplies the product, method, scenario table, findings, verification table, and recommendations. Do not retype the measured tables; generate them, then edit the prose around them.

The builder enforces the project's defect ledger when `--ledger` is passed: a finding that is in the report but not the ledger fails, and so does a status that disagrees (the report says fixed, the ledger says open). It embeds the freeze hash when `--freeze` is passed, and it renders the PDF itself with headless Chrome; pass `--pdf` an absolute or project-relative path.

## Final check

Before delivery, answer:

- Does the summary match the tables?
- Does every fixed finding have a verification line?
- Does the builder agree with the project defect ledger?
- Is the gallery newer than the freeze?
- Does every performance number state its dataset, and did the growth gate run?
- Do the visual, state, accessibility, stability, database, and OpenAPI gates appear in the final verification table when they ran?
- Is every screenshot free of personal data and secrets?
- Can a second engineer rerun the matrix from the method section without asking a question?
