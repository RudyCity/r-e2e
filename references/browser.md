# Browser and screenshot playbook

The browser pass proves what the API cannot: a real user can see the state, reach every control, and read the result at desktop and phone widths.

## Tools

- `agent-browser` for navigation, snapshots, evaluation, and screenshots.
- `scripts/sweep.mjs` for a config-driven route sweep.
- A local HTTP server for the app. Record its exact URL in the project adapter.

Start from a clean browser context. A stale daemon or a stale tab can show a previous build.

```bash
agent-browser close
agent-browser set viewport 1440 900
agent-browser open "$BASE_URL"
agent-browser wait --load networkidle
```

## Signing in

Refs printed by `snapshot` become invalid after navigation, and some controlled inputs re-render on every keystroke. Prefer stable selectors:

```bash
agent-browser click "input[name=username]"
agent-browser keyboard type "$E2E_USER"
agent-browser click "input[type=password]"
agent-browser keyboard type "$E2E_PASS"
agent-browser press Enter
agent-browser wait 2500
agent-browser get url
```

Read credentials from the environment, never from the routes file or the adapter. If the app restores a session asynchronously, a signed-in page can render the login screen for a moment. Poll the address until it settles before measuring.

For a second role, use a separate session or clear cookies first:

```bash
agent-browser --session admin open "$BASE_URL"
agent-browser --session member open "$BASE_URL"
```

Close every session when done.

## Measuring a page

Shell quoting can corrupt JavaScript with quotes, backticks, or `$`. Pass a base64 expression:

```bash
EXPR='JSON.stringify({path:location.pathname,h1:(document.querySelector("h1")||{}).innerText||null,overflow:document.documentElement.scrollWidth-window.innerWidth,imgNoAlt:Array.from(document.querySelectorAll("img")).filter(function(i){return !i.alt}).length})'
agent-browser eval -b "$(printf %s "$EXPR" | base64 -w0)"
```

In PowerShell:

```powershell
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($expr))
agent-browser eval -b $b64
```

`eval --stdin` is unreliable in some builds. Use the base64 argument.

Measure after the page settles:

- `path` equals the intended route,
- the page marker (`h1`, `[data-page]`, or a stable heading) is present and correct,
- `scrollWidth - innerWidth <= 0`,
- `errors` is empty,
- every image has an `alt` attribute,
- `<html lang>` is not empty,
- every button, link, input, select, and textarea has an accessible name,
- `h1` count and duplicate ids are reported as diagnostics.

`alt=""` is valid for a decorative image; the sweep checks that the attribute exists. A control with `aria-label`, `title`, text, or an associated label passes. A bare icon button without one fails.

Clear the error buffer before each route:

```bash
agent-browser errors --clear
```

## The route sweep

`scripts/sweep.mjs` reads `templates/routes.json`, signs in with `E2E_USER` and `E2E_PASS` when asked, and writes one line per route plus screenshots. It clears the browser session at the start unless `--keep-session` is passed, so a public sweep cannot inherit an admin session.

```bash
node scripts/sweep.mjs \
  --base "$BASE_URL" \
  --routes .e2e/routes.json \
  --out tmp/shots/sweep.json \
  --shots tmp/shots \
  --sign-in
```

Run it at 1440x900, then at 390x844. Keep the two result files separate. Run the public routes once without `--sign-in`, because a signed-out visitor is a real requirement.

Pass the previous sweep with `--baseline` to fail on a route that used to pass, a new console error, a new overflow, or a new unnamed control. For the API matrix, `scripts/compare-runs.mjs` does the same for checks and timings.

## Visual diff

A layout can break without changing the text, the overflow, or the console. Compare the live page with a screenshot from the previous sweep:

```bash
node scripts/visual-diff.mjs --base "$BASE_URL" --routes .e2e/routes.json \
  --baseline tmp/shots/previous --out tmp/e2e/visual.json \
  --diff-dir tmp/e2e/diffs --max-diff 0.5 --sign-in
```

Use the same viewport, theme, data, and redaction selectors for both runs. A missing baseline fails unless `--allow-missing` is passed. The diff image for each route is written to `--diff-dir`.

## Redaction

Add a global `redact` selector list to the routes file, or a `redact` list on one route. The sweep applies the selectors before the screenshot:

```json
{
  "redact": ["[data-pii]", ".voter-identity"],
  "routes": [{ "name": "09-voters", "path": "/voters", "redact": [".email"] }]
}
```

The elements get an opaque black fill, transparent text, and a dark image filter. The page is not changed on disk, and the next navigation starts clean. Use a solid cover, never a blur.

## Crawler

When a new screen is added and the hand-written route list is stale, crawl the links:

```bash
node scripts/crawl.mjs --base "$BASE_URL" --start /dashboard \
  --depth 2 --max 50 --out .e2e/routes-crawl.json --sign-in \
  --login-config .e2e/routes.json
```

The crawler skips logout, delete, create, and edit links. Review the result, add the `access` expectations, and merge it into the real route file. A route that is absent from the menu can still exist.

`routes.json` supports:

- `baseUrl`: default base,
- `login`: selectors and path for the sign-in form,
- `routes`: `{ name, path, auth, marker }`, where `marker` is a CSS selector that must exist (default `h1`),
- `variables`: values substituted into `{placeholders}` in a path.

A route that redirects to the login page is a failure. The sweep reports `redirected: true`; do not accept it as a pass.

## Multi-step flow

For a wizard, checkout, kiosk, or approval chain, drive the flow with the UI, not with direct URLs alone:

1. reach the first screen through the same entry a user uses,
2. perform each step and assert the visible confirmation,
3. check the state after a reload,
4. check the terminal state and the "back" path,
5. take one screenshot per meaningful step, not one per click.

If a step is time-limited, extend the limit through the admin surface before the run, or test the timeout separately. Do not let a one-second timer turn a flow test into a flaky test.

## Touch targets

`(pointer: coarse)` does not change with a viewport, and device emulation in headless Chrome may leave it false. Force it through CDP:

1. read the page target from `http://127.0.0.1:<cdp-port>/json/list`,
2. connect to its `webSocketDebuggerUrl`,
3. send `Emulation.setTouchEmulationEnabled` with `{enabled:true,maxTouchPoints:5}`,
4. send `Emulation.setDeviceMetricsOverride` with your phone width, height, scale factor, and `mobile:true`,
5. send `Page.reload` and wait for the app,
6. evaluate `matchMedia("(pointer: coarse)").matches` and the 44 px check.

Without the reload, `coarse` stays false. A keyboard skip link may remain below 44 px; it is not a touch target, so exclude it from the verdict and say why.

## Permission matrix

The sweep proves one signed-in view. The permission matrix proves the boundary:

```bash
node scripts/permission-matrix.mjs \
  --base "$BASE_URL" \
  --routes .e2e/routes.json \
  --roles admin,operator,pengesahan,anonymous \
  --out tmp/e2e/permissions.json
```

Declare a `roles` block in the routes file with the environment variable names and a default expectation per role. Override per route with `access`. A denied route is detected by `denyText`; a signed-out route by the login path. The output is one row per role and route with `expected`, `actual`, and `pass`.

Do not infer permission from the menu. A route can be absent from the navigation and still render for the wrong role.

## Screenshots

- Save to `tmp/shots/`, then copy the final set to `docs/screenshots/<run>/`.
- Name with a number and the screen: `07-billing.png`, `21-approval.png`.
- Take the screenshot after the text and the numbers are correct.
- Use seeded or synthetic data. Redact names, emails, phone numbers, account numbers, identity numbers, and tokens before the image is published.
- A screenshot of an error state is evidence only when the caption says it is an error state.
- Check that every image referenced by the report exists before exporting the PDF.

If the model cannot view images, do not claim a visual judgement. Report the measured DOM values and say that the final visual review is left to a human.

## Report PDF

An HTML report with print CSS can become the PDF through the browser:

```bash
agent-browser --allow-file-access open "file:///absolute/path/report.html"
agent-browser wait --load networkidle
agent-browser pdf docs/report.pdf
```

Check the image count and the PDF size. A 30-section report with missing images is not a deliverable.

## Traps

- A screenshot taken before the data settles is evidence of the wrong state.
- `file://` navigation in the same tab as the app can race a parallel command. Finish the app sweep first, then render the report.
- A long browser session can wedge the daemon. Close it and start a fresh one before blaming the app.
- Do not mix a signed-out public sweep and a signed-in sweep in one result file.
