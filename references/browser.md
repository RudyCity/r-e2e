# Browser and screenshot playbook

The browser pass proves what the API cannot: a real user can see the state, reach every control, and read the result at desktop and phone widths.

## The engine

`scripts/lib/browser.mjs` launches the installed Chrome and drives one page target over the DevTools protocol. It needs Node 22 or newer and Chrome (set `CHROME_PATH` when it is not in a standard location). There is no browser daemon to lose its target between commands, and every probe owns its browser from start to finish.

```js
import { launchBrowser, resolveBase } from "./lib/browser.mjs";

const base = await resolveBase("http://localhost:3000"); // swaps to 127.0.0.1 once and warns
const browser = await launchBrowser({ width: 1440, height: 900 });
try {
  await browser.emulate({ width: 1440, height: 900, timezone: "Asia/Jakarta", locale: "id-ID" });
  await browser.goto(`${base}/items`, { path: "/items", waitFor: "h1", settleMs: 900 });
  await browser.screenshot("tmp/shots/items.png");
} finally {
  await browser.close();
}
```

`agent-browser` is still available for exploration, and `sweep.mjs --engine agent` keeps the old path for a project that cannot run Chrome directly. Do not mix the two engines in one evidence set.

## Emulation

- `emulate({ width, height })` fixes the viewport; `touch: true` switches `(pointer: coarse)` on and needs a reload before media queries apply.
- `timezone` and `locale` make timestamps and number formats deterministic; set them from the adapter's report timezone.
- `colorScheme` and `reducedMotion` emulate the media features.
- `fixedTimeMs` pins `Date` for captures that must not drift. Never use it for a flow that depends on timers.
- `--viewport 390x844 --touch` on the sweep is the phone pass; the accessibility gate measures reflow at 320px separately.

## Signing in

Prefer the real form once per role, then reuse the cookie:

```js
await browser.signIn({ baseUrl, path: "/masuk", userValue: process.env.E2E_USER, passValue: process.env.E2E_PASS });
```

The helper clears cookies, fills the fields, clicks the submit button (falling back to Enter), and throws with the visible page text when it does not leave the login path. For a second role, clear cookies or start a second browser.

## Measuring a page

`browser.evaluate` returns the value of an expression; `evaluateJson` parses a JSON string. Pass expressions as strings inside the script, never through a Windows shell.

Measure after the page settles:

- `path` equals the intended route,
- the page marker (`h1` or a stable selector) is present,
- `scrollWidth - innerWidth <= 0`,
- the console and page error buffers are empty,
- every image has an `alt` attribute,
- `<html lang>` is not empty,
- every button, link, input, select, and textarea has an accessible name,
- duplicate ids and small touch targets are reported as diagnostics.

The sweep implements those checks. A failed subresource is reported by the network buffer, not as a console error; a 4xx from an endpoint is data state, a 5xx or a network failure is not.

## The route sweep

```bash
node scripts/sweep.mjs --base "$BASE_URL" \
  --routes .e2e/routes.json --out tmp/shots/sweep.json \
  --shots tmp/shots --sign-in \
  --timezone Asia/Jakarta --locale id-ID
```

Screenshots are written to absolute paths, so a headless browser cannot resolve them against its own working directory. The sweep fails on a missing marker, a redirect to login, horizontal overflow, a console error, a missing language, an unnamed control, an image without `alt`, a 5xx, or a network error. Run it signed in, signed out, and at a phone viewport; keep the three result files apart.

Pass the previous sweep with `--baseline` to fail on a route that used to pass, a new console error, a new overflow, or a new unnamed control. For the API matrix, `scripts/compare-runs.mjs` does the same for checks and timings.

## Visual diff

```bash
node scripts/visual-diff.mjs --base "$BASE_URL" --routes .e2e/routes.json \
  --baseline tmp/shots/previous --out tmp/e2e/visual.json \
  --diff-dir tmp/e2e/diffs --mask "[data-e2e-volatile]" --sign-in
```

- The current capture and the baseline must use the same viewport, timezone, locale, colour scheme, and data.
- The baseline directory records those settings and an optional dataset hash in `.r-e2e-visual.json`. A different viewport or dataset is refused unless `--allow-data-drift` is passed.
- Live regions (clocks, counters, fresh audit rows) make two honest captures differ. Declare them as `visualMask` in the routes file, pass `--mask`, or add `data-e2e-volatile`. Their rectangles are read from the current page and ignored in both images.
- `--auto-mask` captures the page twice and masks the tiles that moved between the two shots. It catches animations, spinners, and a ticking clock; it does not catch rows that changed since the baseline was captured. For that, use `--data-cmd`: a changed dataset is refused instead of diffed.
- Each route writes a diff image with changed pixels in red and masked pixels in grey, and the evidence records changed and compared pixels.

Without masks, a data-driven screen can legitimately differ a few percent between two runs. That is a finding about the test, not the layout; mask the region or compare against a capture taken from the same data moments earlier.

## Redaction

Add a global `redact` selector list to the routes file, or one per route:

```json
{
  "redact": ["[data-pii]", ".voter-identity"],
  "routes": [{ "name": "09-voters", "path": "/voters", "redact": [".email"] }]
}
```

The elements get an opaque black fill, transparent text, and a dark image filter. The page is not changed on disk.

## Multi-step flow

For a wizard, kiosk, or approval chain, drive the flow with the UI, not with direct URLs alone:

1. reach the first screen through the same entry a user uses,
2. perform each step and assert the visible confirmation,
3. check the state after a reload,
4. check the terminal state and the "back" path,
5. take one screenshot per meaningful step.

If a step is time-limited, extend the limit through the admin surface, or test the timeout separately.

## Touch targets

`(pointer: coarse)` does not change with a viewport. The engine switches it with `Emulation.setTouchEmulationEnabled`, sets the mobile metrics, and reloads:

```bash
node scripts/sweep.mjs --base "$BASE_URL" --routes .e2e/routes-touch.json \
  --viewport 390x844 --touch --sign-in
```

A control counts as a 44px target when its visible box is large enough, or when an invisible box keeps every sampled point of a 44x44 square around its centre on the control. A keyboard skip link is reported and excluded: it is not a touch target. Name such controls once in `touchExclude` in the routes file (or per route) so the verdict does not have to special-case their markup; the sweep scrolls each candidate into view before sampling, because a control below the fold has no viewport box.

## Permission matrix

The sweep proves one signed-in view. The permission matrix proves the boundary:

```bash
node scripts/permission-matrix.mjs --base "$BASE_URL" \
  --routes .e2e/routes.json --roles admin,operator,anonymous \
  --out tmp/e2e/permissions.json
```

Declare a `roles` block with environment variable names and a default expectation per role; override per route with `access`. A denied route is detected by `denyText`, case-insensitive; a signed-out route by the login address.

## Accessibility gate

```bash
node scripts/a11y.mjs --base "$BASE_URL" --routes .e2e/routes.json \
  --out tmp/e2e/a11y.json --shots tmp/shots/a11y --sign-in
```

- Contrast is computed from the rendered foreground and the first opaque ancestor background: 4.5:1 normal, 3:1 large (24px, or 18.66px bold). Text over a background image is reported as unchecked instead of guessed. Computed colors in `oklch()` and `color(srgb ...)` are converted to sRGB (with a canvas normalization fallback) so Tailwind v4 tokens do not become false failures. State-audit exits explicitly after writing evidence so a slow Chrome teardown cannot mask the gate status.
- Focus walks Tab and records the sequence. Focus that drops to `<body>` before any control is a failure; leaving the document after the last control is a normal wrap.
- Reflow: 320x800 must not need horizontal scrolling.
- Reduced motion: long animations under `prefers-reduced-motion: reduce` are reported; `--strict-motion` fails on them.

## Screenshots

- Save to `tmp/shots/`, then copy the final set to `docs/screenshots/<run>/`.
- Name with a number and the screen: `07-billing.png`, `21-approval.png`.
- Take the screenshot after the text and the numbers are correct.
- Use seeded or synthetic data. Redact personal data before publishing.
- Check that every image referenced by the report exists and is non-empty; the report builder does this and refuses a stale gallery.
