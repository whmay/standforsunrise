# Website contribution registration migration

Status: website registration is connected to the existing Google ledger through the Cloudflare backend. Both visitor pages initialize successfully without Google browser navigation. Contribution entry points now use register.html. Automated tests and live terms/session loading were verified; a real form submission and registration-email delivery remain to be checked by the organization. No payment or synthetic donor record was created during cutover.

Files to publish at the website root: `register.html`, `registration-config.js`.
Backend: `contribution-api/worker.mjs` and `contribution-api/wrangler.jsonc`.
Apps Script addition: `zelle-registration/apps-script/Bridge.gs` (same existing project and ledger).

## Deployment

1. Add Bridge.gs to the existing Apps Script project. Set a new random 32+ character BRIDGE_SECRET in Script Properties. Do not reuse or change TOKEN_SECRET. Keep the sheet private. Update the existing deployment to a new version, executing as the organization account, access Anyone.
2. In Cloudflare create a managed Turnstile widget for standforsunrise.org and www.standforsunrise.org. Set its public site key as TURNSTILE_SITE_KEY. Store TURNSTILE_SECRET and the same BRIDGE_SECRET as Worker secrets, never in git or browser JavaScript. Configure LIMITER according to wrangler.jsonc. Deploy only the Worker; the existing website and DNS do not need to move.
3. Set the deployed workers.dev URL in registration-config.js. The allowed origins are exactly https://standforsunrise.org and https://www.standforsunrise.org. The form sends no Google cookies; only Worker makes the authenticated server request.
4. Preview the new page and test both methods. Test a saved synthetic registration with an organization-controlled email, verify ledger row/terms hash/reference and the registration email. Retry the same session after an ambiguous response to verify one row and no duplicate email. Never trigger a real payment as a test. Verify unpaid records cannot send receipts. Compare terms at API /api/terms to the reviewed source. Test a normal multi-account Google browser and an anonymous browser.
5. Only after success, change the two buttons in contribute.html to register.html?method=zeffy and register.html?method=zelle. Merge and deploy the tested branch.

## Behavior and privacy

- No amount input. Full name, email, phone, explicit terms acceptance required.
- Existing pending/verified ledger state and manual receipt workflow are unchanged.
- Registration-only email does not acknowledge received funds.
- Backend signs calls to Apps Script, validates Turnstile hostname/action/session, rate limits, limits input size, allows only registration fields, and fails closed. Cloudflare handles submitted contact information in transit; the existing Google ledger remains the record store.
- No personal data in URLs, browser persistent storage, console logging, or Worker application logs. Session storage holds only signed non-identifying session data for safe retries. Worker invocation monitoring can remain enabled; the application does not log request bodies, contact details, or secret values.
- A timeout never unlocks payment options. Retry keeps the same registration session/reference.
- /api/terms serves the exact current Apps Script Terms snapshot without Google browser navigation. No substantive terms changes are included.
- BRIDGE_SECRET is separate from TOKEN_SECRET and only in server-side secret stores. Public frontend must never contain either secret.
- To roll back, restore contribution buttons to the existing canonical Apps Script URLs. Keep existing registration rows and receipt statuses.

Tests (no live records or emails): `node contribution-api/tests/worker.test.mjs`.
