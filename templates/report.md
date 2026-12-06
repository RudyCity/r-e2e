# End-to-end verification report: [product]

Date: [local date and time, timezone]
Environment: [OS, runtime, browser, viewport]
Dataset: [baseline or copy, row counts]
Evidence: [tmp/e2e/hasil.json, browser sweep file, screenshot directory]

## 1. Summary

- [n of n checks passed across n areas]
- [the journey that was played, from empty state to final state]
- [n routes at desktop, n at phone, n errors, n overflow]
- [n defects fixed, n open, the highest severity]
- [the one performance finding that matters]

## 2. Method

Commands, dataset, ports, copy paths, browser and viewport, and what was not verified. State the timezone used for timestamps.

## 3. Scenario

| Item | Value |
| --- | --- |
| Main entity | [name, id, final state] |
| Roles | [roles used] |
| Records created | [counts per entity] |
| Final state | [published, sealed, archived, etc] |
| Public surface | [what a signed-out visitor sees] |

## 4. Results per area

| Area | Pass | Total |
| --- | --- | --- |
| [area] | [n] | [n] |
| **Total** | **[n]** | **[n]** |

## 5. Findings

### 5.1 Summary

| ID | Finding | Severity | Status |
| --- | --- | --- | --- |
| F-01 | [one line] | [high/medium/low] | [fixed/open] |

### 5.2 Fixed

#### F-01 [title]

Symptom:
Evidence:
Cause: [path:line]
Fix: [path:line]
Verification:

### 5.3 Open

#### F-0n [title]

Symptom:
Impact:
Recommendation:

## 6. Performance

| Endpoint | Dataset | Median | p95 | Max |
| --- | --- | --- | --- | --- |
| [endpoint] | [rows] | [ms] | [ms] | [ms] |

Growth risks and projections, with the assumption stated.

## 7. Screenshots

All files are in `docs/screenshots/[run]/`.

![screen](screenshots/[run]/[file].png)
*[caption]*

## 8. Final verification

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | [command] | [exit] |
| Build | [command] | [exit] |
| Matrix | [command] | [n/n] |
| Destructive probes | [command] | [n/n] |
| Browser desktop | [n routes, size] | [errors, overflow] |
| Browser phone | [n routes, size] | [errors, overflow] |
| Permission matrix | [command] | [n/n] |
| Response shapes | [command] | [0 breaking] |
| Visual diff | [command] | [n/n under threshold] |
| State audit | [command] | [n/n] |
| Stability | [command] | [0 flaky] |
| Database checks | [command] | [n/n] |
| Secrets scan | `node scripts/scan-sensitive.mjs .` | [clean or findings] |

## 9. Priority recommendations

1. [before release]
2. [performance or growth]
3. [follow-up]
