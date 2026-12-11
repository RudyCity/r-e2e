# Security and redaction

An end-to-end report is evidence, and evidence can leak. This file is the gate between a useful report and a public incident.

## What counts as sensitive

| Class | Examples | Rule |
| --- | --- | --- |
| Secret | passwords, API keys, session cookies, private keys, webhook signing secrets, database URLs with credentials | never in a file, a screenshot, a log, a report, or a shell history |
| Personal data | names, emails, phone numbers, addresses, identity numbers, account numbers, dates of birth, photos | use synthetic data or redact before publishing |
| Internal data | private hostnames, internal IPs, customer names, revenue, unannounced features, admin URLs | publish only with explicit permission |
| Operational data | audit logs, rate-limit counters, raw voter or order rows | aggregate or redact |

The project adapter must name which of these exist in the product and which dataset the screenshots use.

## How to keep secrets out

- Put credentials in environment variables named by the adapter, for example `E2E_ADMIN_USER` and `E2E_ADMIN_PASS`.
- The adapter stores variable **names**, never values.
- Add `.env`, `.env.*`, `*.db`, `*.sql`, `tmp/`, and `data/` to `.gitignore` before the first commit.
- Never paste a cookie or an `Authorization` header into a report. If a header must be shown, replace the value with `[REDACTED]`.
- A test user's password is still a credential. Generate it at runtime for a throwaway account, or read it from the environment.
- Do not commit a copied database, a database dump, a screenshot of a mailbox, or a HAR file.

## Screenshots and personal data

The safest option is a seeded or synthetic dataset with fictional people. If the product only has realistic data:

1. use a copy of the database and replace personal fields with generated values,
2. or redact the fields in the image before publishing, with a solid block rather than a blur,
3. or crop the screen so the personal data is not in frame.

Redaction must be irreversible in the delivered file. A blur or a semi-transparent box can be reversed or read through. Use an opaque rectangle and re-export the image.

Check the image at full size, not just the thumbnail. Pagination, a second column, or a tooltip can reintroduce the field.

The sweep supports selector-based redaction. Add `redact` to the routes file or to one route, and the listed elements are covered with an opaque black fill before the screenshot. The cover is applied in the live page, not written back to the app. Keep the selector list in the adapter so every run uses the same cover.

## Report redaction

Before publishing a report:

- replace real names with `[NAME]` or a fictional name,
- replace emails, phones, and identity numbers with `[REDACTED]`,
- replace tokens and cookies with `[REDACTED]`,
- replace internal hostnames and IPs with `example.internal`,
- remove absolute paths that reveal a user name or a machine layout,
- check that a code block does not contain a secret from a failed request,
- check the PDF metadata if the tool writes an author or a local path.

## Pre-publication checklist

1. `git status --short` shows only intended files.
2. `git ls-files` contains no `.env`, database, dump, screenshot with personal data, or report with real people.
3. Run the scanner over the working tree, with the documented allowlist when the project has one:

   ```bash
   node scripts/scan-sensitive.mjs . --allow .e2e/scan-allow.json
   ```

4. Run the scanner over the staged files and over the history you intend to publish. A single fresh commit is easier to audit than a long history.
5. Search manually for the product's own sensitive words: internal domains, test account names, and the names of real people.
6. Check the repository visibility and the remote URL before pushing. `git remote -v` must not contain a token.
7. If a secret was ever committed, rotate it first. Deleting the file is not enough; the value stays in history and in forks.

The scanner is a net, not a guarantee. Read the diff.

## Security headers gate

A page can render perfectly while sending no Content-Security-Policy, allowing itself to be framed by anyone, and setting a session cookie without HttpOnly. `scripts/security-headers.mjs` makes those response properties a release gate:

```bash
node scripts/security-headers.mjs --config .e2e/security-headers.json \
  --out tmp/e2e/security-headers.json
```

The config names the responses to check (the home page, the login response, an API route) and what each must carry: CSP (with optional required directives), a clickjacking defence (`X-Frame-Options` DENY/SAMEORIGIN or CSP `frame-ancestors`), `nosniff`, referrer and permissions policy, HSTS, and forbidden leak headers such as `x-powered-by`. Every `Set-Cookie` on a checked response must carry the adapter's flags: HttpOnly (unless the cookie is named in `allowHttpOnly`, with a reason), a SameSite value, and Secure.

Three judgement calls are built in, and the evidence records them as skips rather than hiding them:

- HSTS and the cookie Secure flag are required automatically only when the base URL is https. Over plain http browsers reject Secure cookies, so the check is skipped and reported as skipped; probe a production-like https copy when those flags must be proven.
- `SameSite=None` without Secure always fails, on any scheme.
- Redirects are not followed. A login that answers 302 is checked as that 302, headers and cookie included, which is the response that matters.

Cookie values are never printed or written to the evidence file; only names and flags. Request bodies in the config may reference environment variables with `{ "env": "NAME" }`, resolved at runtime like the shape manifest.

## Scanner patterns

`scripts/scan-sensitive.mjs` flags:

- private key headers,
- common cloud and source-host token prefixes,
- `password`, `secret`, `token`, and `api_key` assignments with a literal value,
- absolute home paths on Windows, Linux, and macOS,
- email addresses,
- long high-entropy strings in suspicious keys.

It reports the file and line, not the matched value. Add project-specific patterns with `--patterns .e2e/redaction.txt`, one regular expression per line.

False positives are normal. A seed script must set the documented demo password, and a fixture must know its own token; those literals are legitimate and must stay visible. Exempt them in `.e2e/scan-allow.json`:

```json
{
  "allow": [
    { "file": "scripts/seed.ts", "pattern": "literal secret assignment",
      "reason": "the seeder creates the documented demo accounts" }
  ]
}
```

A rule needs `file`, `pattern`, and a non-empty `reason`; a rule without a reason is ignored, so the exemption list cannot grow silently. `file` matches a path suffix or a `*` pattern, `pattern` is the finding name, and an optional `line` narrows it to one line. Exemptions are printed as ALLOW and counted in the JSON. Review the allowlist whenever the scanner changes a rule.

## Public repository checklist

- a `LICENSE` file,
- a `README.md` that explains what the project is and how to use it,
- no build output, no dependency directory, no editor state,
- no secrets in examples; use `$ENV_VAR` or `[REDACTED]`,
- no screenshots of a real product unless the owner approved,
- a short security note that says how to report a problem.

If the repository exists only to publish a skill, publish the skill and its templates, not the application that inspired it.
