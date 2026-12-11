# Domain playbooks

The generic method in `SKILL.md` is the floor. These are the extra probes that catch defects in the domains that cause the most expensive release failures. Read the sections that apply to the product, not all of them.

## 1. Authentication, sessions, permissions

What to test:

- anonymous access to every protected route,
- one login per role, with the exact permissions each role should hold,
- a forbidden action for every role, not only the main one,
- session expiry and logout invalidation,
- password change and reset flows,
- lockout and rate limits,
- a session token replayed after logout.

Invariants:

- a role can never perform another role's write,
- a session is invalid after logout or a password change,
- a rotated token cannot be replayed,
- a lockout is keyed on a value the client cannot choose.

Traps:

- permissions checked in the page but not in the API,
- a bulk or export endpoint that skips the role check,
- a nested resource that trusts the parent id from the URL,
- a rate limit keyed on `X-Forwarded-For` or another client header,
- a locked account that answers a different error to a valid password, leaking which part failed.

## 2. Money, pricing, ledgers

What to test:

- create an order and a line item, then assert the total,
- apply a discount, tax, and refund in different orders,
- concurrent purchase of the last item,
- currency rounding at the edges,
- an idempotent retry of the same payment,
- a webhook that arrives twice.

Invariants:

- sum of line items plus tax minus discount equals the total,
- a refund never exceeds the captured amount,
- the ledger sum equals the displayed balance,
- the same idempotency key never creates two charges.

Traps:

- floating point money,
- a total computed in the UI and trusted by the API,
- a cancelled order that still reserves stock,
- a retry that doubles a charge,
- a refund without a reference to the original charge.

## 3. Inventory, quota, counters

What to test:

- decrement at the last unit,
- two concurrent checkouts,
- a quota consumed by a failed operation,
- a counter rebuilt from the ledger and compared with the stored value,
- a soft-deleted record that still counts.

Invariants:

- never below zero,
- the stored counter equals the sum of the events,
- a failed operation releases its reservation.

## 4. Queues, jobs, webhooks, retries

What to test:

- a job that runs twice,
- a job that fails and retries,
- a webhook delivered twice and out of order,
- an event with a missing object,
- a dead-letter path.

Invariants:

- the handler is idempotent by event id,
- an out-of-order event does not roll back a newer state,
- a retry does not duplicate the side effect,
- the job records the attempt and the final state.

Traps:

- a webhook handler that trusts the payload without verifying the signature,
- a retry that sends a second email or creates a second charge,
- a queue consumer that acknowledges before the write commits.

## 5. Files: upload, download, export, import

What to test:

- upload an allowed file and read it back,
- reject a wrong type, an oversized file, and an empty file,
- a file name with unicode and spaces,
- download with and without permission,
- an export with zero rows and with many rows,
- an import with a header, a duplicate, and an invalid row.

Invariants:

- a file is readable only by an allowed role,
- the stored type is validated by content, not only by extension,
- an import is atomic or reports partial rows,
- an export uses the same filter as the list.

Traps:

- an upload path built from the client file name,
- a download endpoint that trusts an id from the URL,
- a CSV export that opens a formula injection,
- an import that writes half the rows before an error.

## 6. Real-time: WebSocket, SSE, polling

What to test:

- connect, receive an event, disconnect, reconnect,
- two clients on the same channel,
- a message for a resource the client may not read,
- a slow consumer and a burst,
- a poll that runs while the page is hidden.

Invariants:

- a client receives only its own scope,
- reconnect does not miss a terminal event,
- a duplicate delivery does not duplicate the UI effect,
- the poll stops after navigation.

Traps:

- an event channel keyed only on the client-provided room id,
- the last event lost during reconnect,
- a poll that stacks timers,
- a payload that includes another tenant's data.

`collectSse(url)` and `collectWs(url)` in `scripts/lib/runner.mjs` collect the events without a browser, with a timeout that reports the partial list instead of hanging. Two clients on one channel is a `concurrent()` probe: collect from both at once and compare what each scope received.

## 7. Multi-tenant and scoping

What to test:

- every list and detail as tenant A and as tenant B,
- an id from tenant B used in tenant A,
- a role that belongs to two tenants,
- an export or search that crosses the boundary,
- a cache key without the tenant.

Invariants:

- a tenant never sees or mutates another tenant's row,
- the cache key contains the tenant,
- a background job runs in the right tenant.

Traps:

- scope added to the list but not to the detail,
- an admin bypass that accepts any id,
- a shared cache or a global counter.

## 8. Search, filters, pagination

What to test:

- first page, last page, and a page past the end,
- the same row never appears twice across pages,
- a filter that changes the total,
- a sort with equal keys,
- a search with a wildcard, a quote, and a very long string,
- a filter and a search combined.

Invariants:

- the total matches the filtered set,
- ordering is stable with a tiebreaker,
- the query is parameterised.

Traps:

- an unstable sort with no id tiebreaker,
- a page size taken from the client without a maximum,
- an `OR` filter that ignores the tenant,
- a search that leaks a count of another user's rows.

`collectPages(client, path, { pageSize })` walks the whole list and returns `duplicates` (ids seen on more than one page), the declared total, and whether the walk completed. Assert all three; a total that matches while a row appears twice is the defect this probe exists to catch.

## 9. Accessibility and mobile

What to test:

- heading order and one page marker,
- a name for every control,
- keyboard focus order and a visible focus ring,
- a dialog that traps focus and closes with Escape,
- a phone width with no horizontal overflow,
- touch targets on a coarse pointer.

Traps:

- a clickable `div` with no role and no key handler,
- an icon button with no accessible name,
- a disabled state that is only a colour,
- a fixed width that overflows at 320 px.

The sweep measures the first two, overflow, and unnamed controls. Keyboard order and focus still need a manual or scripted pass.

## 10. Privacy, retention, deletion

What to test:

- a delete that removes or anonymises the record,
- an export that includes only the requested scope,
- a log that omits secrets and personal data,
- an account deletion that removes sessions and tokens,
- a retention job that removes old data.

Invariants:

- a deleted record is not readable by id,
- a log or analytics event does not contain a password, token, or identity number,
- a soft delete is excluded from every read path.

## 11. GraphQL and API-only products

What to test:

- introspection in production, if it should be disabled,
- a query with an alias that bypasses a limit,
- a mutation with an extra field (mass assignment),
- a nested object from another owner,
- a batch request with one unauthorised operation,
- a depth or complexity bomb.

Invariants:

- the resolver checks the same permission as the REST route,
- the field-level scope applies to nested objects,
- a batch fails as a unit or reports per-operation errors.

The runner exports `graphql()` for the request; write the permission checks by hand.

## 12. Email, notifications, external callbacks

What to test:

- a mail catcher or sandbox captures the message,
- a link in the message works once,
- a callback with a bad signature is rejected,
- a retry sends one message,
- the message content does not contain a secret.

If the project has no mail catcher, use `scripts/smtp-capture.mjs`: point the app at `smtp://127.0.0.1:<port>`, trigger the mail, and inspect the captured envelope and body. It is a test sink, not a mail server. Never send to a real address from an automated test.

For an outgoing webhook, point the app at `scripts/webhook-capture.mjs`, trigger the event, and inspect the captured headers and body. The script redacts `authorization` and `cookie` but keeps signature headers for verification. Send the same event twice and assert idempotency.

## Choosing probes

Start with the domains the product cannot survive without. Money, permissions, and the main state machine come before search polish. A report that says "all pages render" but never checked a ledger is not a release gate.
