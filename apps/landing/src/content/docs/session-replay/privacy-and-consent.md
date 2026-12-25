---
title: "Browser SDK privacy, consent & masking"
description: "Configure @maple-dev/browser for consent banners, cookieless or memory-only persistence, Global Privacy Control, DOM masking, and URL redaction."
group: "Session Replay"
order: 3
navLabel: "Privacy & consent"
---

`@maple-dev/browser` masks `<input>` values and credential-shaped URL parameters by default, and honors Global Privacy Control automatically. Use the `privacy` options in `MapleBrowser.init()` to hold capture until consent, run without cookies or browser storage, mask rendered text, or scrub custom URL paths.

## Consent

Capture is on by default. Set `privacy.requireConsent: true` to hold all tracing, replays, and events until the user agrees, then call `setConsent()`:

```ts
import { MapleBrowser } from "@maple-dev/browser"

MapleBrowser.init({
	ingestKey: "maple_pk_...",
	serviceName: "acme-web",
	privacy: { requireConsent: true },
})

// once the banner is accepted
MapleBrowser.setConsent(true)
```

Revoking consent (`MapleBrowser.setConsent(false)`) stops capture immediately without uploading buffered data, and deletes any queued offline batches. A later grant starts a new session.

- **Global Privacy Control (GPC)** is honored regardless of `requireConsent`. It suppresses the persistent visitor ID (the one cross-session identifier the SDK stores) while leaving session-scoped capture active.
- **`doNotTrack`** is ignored unless you set `privacy.respectDoNotTrack: true`.
- **`privacy.persistVisitorId: false`** turns the persistent visitor ID off entirely and deletes any stored ID.
- **`privacy.captureUserEmail: false`** prevents sending the email passed to `identify()`.

## Persistence modes

Choose how `@maple-dev/browser` stores visitor and session state on the device with `privacy.persistence`:

| Mode | Device storage | Unique visitors | New vs. returning | Session across page reloads |
| --- | --- | --- | --- | --- |
| `"browser"` (default) | localStorage + cookie | Across days & subdomains | Yes | Kept within tab |
| `"cookieless"` | None | Within each UTC day (gateway hash) | No | New session per full load |
| `"memory"` | None | Not counted | No | New session per full load |

### Memory-only mode

For sites that must not store anything on the device, set `privacy.persistence: "memory"`:

```ts
MapleBrowser.init({ ingestKey, serviceName, privacy: { persistence: "memory" } })
```

The SDK writes no cookies, `localStorage`, `sessionStorage`, or IndexedDB. Sessions, replays, traces, errors, and `track()` events still work within a page load. Trade-offs:

- **Each full page load is a new session.** A reload or full-page navigation starts a new session and replay. Single-page apps keep one session across client-side navigations.
- **No visitor ID.** Unique, new, and returning visitors are not counted, and anonymous visits cannot be linked to a signed-in account. `identify()` still attaches the user to the current session.
- **No offline queue.** `transport.offline` stores no failed batches, and the last replay chunk of a closing page uploads only if it finishes before unload.

Turning `"memory"` on also deletes visitor ID and visit cookies from an earlier configuration. The setting only tightens: if two SDKs on a page disagree, `"memory"` wins.

### Cookieless mode

To count daily unique visitors without storing anything on the device, set `privacy.persistence: "cookieless"`:

```ts
MapleBrowser.init({ ingestKey, serviceName, privacy: { persistence: "cookieless" } })
```

On the device it behaves like memory-only mode (zero storage, new session per full page load). The difference is the visitor ID: Maple's ingest gateway derives a daily visitor ID from a salt that rotates every UTC day, your organization, the client IP address, and the user agent, and deletes each salt after two days:

- **Unique visitors are counted within each UTC day, not across days.** The same person visiting on Monday and Tuesday counts as two visitors.
- **New vs. returning is unavailable.** Every cookieless session is reported as not new.
- **Privacy signals still apply.** Without consent under `requireConsent`, with Global Privacy Control, with `respectDoNotTrack` and Do Not Track, or with `persistVisitorId: false`, no visitor ID is derived.

If two SDKs on a page set different modes, `"memory"` wins over `"cookieless"`.

## Linking a marketing site to your app

In default `"browser"` persistence mode, the visitor ID is stored in **both** `localStorage` and a cookie scoped to your registered domain, so `example.com` and `app.example.com` resolve to the same visitor. Initialize the SDK on both sites and an anonymous marketing visit links to the signed-in app sessions it later becomes.

The **session** ID is never shared across origins: each origin keeps its own session, and the visitor ID joins them.

The SDK finds the registered cookie domain by probing parent domains until the browser accepts the cookie (no bundled public-suffix list). Override it if needed:

```ts
MapleBrowser.init({
	// …
	privacy: {
		crossSubdomainCookie: true, // default; false keeps the cookie host-only
		cookieDomain: "example.com", // explicit Domain= (no leading dot)
	},
})
```

## Privacy and masking

`privacy.maskAllInputs` is **on by default**, masking every `<input>` value before it leaves the browser. Set `privacy.maskAllText: true` to mask all rendered text and omit captured click-target text from session events. Console levels you list in `logs.captureConsole` are still sent with their text.

To block specific elements or subtrees from session replays, add rrweb attributes or classes:

- `data-rr-block` attribute or `.rr-block` class: blocks an element and its subtree (recorded as a placeholder).
- `.rr-ignore` class: ignores input events on an element.

```html
<div class="rr-block">
	<!-- never captured in the replay -->
	<CreditCardForm />
</div>
```

## Redacting URLs

The SDK automatically replaces credential-shaped query and fragment parameters (`token`, `code`, `access_token`, `password`, and similar) in every URL it sends. To redact additional path segments or parameters, pass `privacy.sanitizeUrl`. It runs after built-in redaction on session entry/exit URLs, event rows, network events, replay metadata, and span attributes:

```ts
MapleBrowser.init({
	ingestKey: "maple_pk_...",
	serviceName: "acme-web",
	privacy: {
		// hide invite codes in paths like /invite/abc123
		sanitizeUrl: (url) => url.replace(/\/invite\/[^/?#]+/, "/invite/:code"),
	},
})
```

## Next steps

- [Browser SDK reference](/docs/session-replay/browser-sdk): full configuration options for tracing, Web Vitals, errors, logs, and replay.
- [Session replays](/docs/session-replay/replays): find, filter, and play back recorded sessions.
- [Web analytics](/docs/product-events/web-analytics): how visitor IDs and cookieless mode affect unique and returning counts.
- [Redaction and privacy](/docs/ingestion/redaction): client-side and gateway redaction for backend OpenTelemetry spans and logs.
