---
title: "Browser SDK: RUM, tracing & replay"
description: "Set up @maple-dev/browser for OpenTelemetry browser tracing, RUM, Web Vitals, session replay, Web analytics, custom events, and consent."
group: "Session Replay"
order: 1
navLabel: "Browser SDK"
---

`@maple-dev/browser` adds OpenTelemetry browser tracing (Real User Monitoring / RUM), logs, Core Web Vitals, error capture, Web analytics, custom events, and session replay to a website in one package. Everything it sends is OpenTelemetry (OTLP traces and logs), apart from the replay recording itself. Every span and replay event carries the same `session.id`, linking traces and replays together.

> **One SDK, three capabilities:**
> - **Framework route spans, data loaders & SSR trace joining:** start with [Frontend tracing](/docs/frontend).
> - **Drop-in session replay, RUM, Web Vitals & full options:** you're in the right place.
> - **Web analytics without video recordings:** set `replay: { enabled: false }`—page views, sessions, and `track()` events still feed [Web analytics](/docs/product-events/web-analytics).
> - **Using Effect?** `@maple-dev/effect-sdk/client` includes the same replay engine lazily loaded; see [Effect SDK in the browser](/docs/sdks/effect-client#session-replay-and-sessions). Run replay from one SDK, not both.

## Install

```bash
npm install @maple-dev/browser
```

## Quick start

Call `MapleBrowser.init` once, as early as possible in your app's entrypoint:

```ts
import { MapleBrowser } from "@maple-dev/browser"

MapleBrowser.init({
	ingestKey: "maple_pk_...", // public ingest key
	serviceName: "acme-web",
	// region: "eu", // uncomment for EU organizations
})
```

Use a **public** ingest key (`maple_pk_…`) from **Settings → Ingestion**, or the public token of a **Browser** source you connect under **Sources** (`maple_src_pk_…`). Both are safe to ship in browser code. Ingest keys belong to one region, so set `region: "eu"` if your organization is in the EU region.

That single call:

- starts OpenTelemetry browser tracing, auto-instrumenting `fetch` and `XMLHttpRequest` and exporting to Maple's ingest (`POST /v1/traces`);
- records uncaught errors and unhandled promise rejections as error spans;
- records the session with rrweb, in chunks of about 5 seconds or 100 KB, gzipped with the browser's `CompressionStream` and uploaded to `POST /v1/sessionReplays/blob`;
- writes session metadata at start (`active`) and on page hide (`ended`), including the trace ids observed during the session.

The SDK is best-effort. A telemetry network failure never throws into your app.

`init()` returns a handle, `{ sessionId, shutdown }`, for reading the active session id and tearing telemetry down. See [Sessions](#sessions).

## Configuration

Every field accepted by `MapleBrowser.init`, grouped by area:

### Core & identity

| Option             | Type               | Default       | Description                                                                                                                                                                     |
| ------------------ | ------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serviceName`      | `string`           | none          | **Required.** Service name reported on traces and stored on replay sessions.                                                                                                    |
| `ingestKey`        | `string`           | none          | Public ingest key (`maple_pk_...`), sent as `Authorization: Bearer`. Leave unset only when `endpoint` points at your own proxy that adds the key.                               |
| `region`           | `"us"` \| `"eu"`   | `"us"`        | Region of your Maple organization (`"us"` → `https://ingest.maple.dev`, `"eu"` → `https://ingest.eu.maple.dev`). Ignored when `endpoint` is set.                                |
| `endpoint`         | `string`           | from `region` | Ingest base URL. Overrides `region`. Use it for a first-party proxy.                                                                                                            |
| `serviceNamespace` | `string`           | none          | Logical group this service belongs to, sent as `service.namespace` on traces.                                                                                                   |
| `serviceVersion`   | `string`           | none          | Service version or commit SHA, attached to traces.                                                                                                                              |
| `environment`      | `string`           | none          | Deployment environment, for example `"production"`.                                                                                                                             |
| `user`             | `object`           | none          | End-user identity: `id`, `email`, `username`, `groupId`, `groupName`, `traits`. See [Identifying users](#identifying-users).                                                    |
| `transport.offline`| `boolean`          | `false`       | Keep batches that could not be sent in IndexedDB and send them later. See [Offline](#offline).                                                                                  |
| `userId`           | `string`           | none          | **Deprecated.** Bare user ID. Use `user` instead (`user` wins when both are set).                                                                                               |

### Tracing & performance

| Option                                 | Type                      | Default | Description                                                                                                                                             |
| -------------------------------------- | ------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracing.enabled`                      | `boolean`                 | `true`  | Enable OpenTelemetry browser tracing.                                                                                                                   |
| `tracing.instrumentFetch`              | `boolean`                 | `true`  | Create spans for `fetch()` calls. Set `false` when another tracer already instruments requests.                                                         |
| `tracing.instrumentXhr`                | `boolean`                 | `true`  | Create spans for `XMLHttpRequest` calls (axios and older clients).                                                                                      |
| `tracing.propagateTraceHeaderCorsUrls` | `Array<string \| RegExp>` | `[]`    | Cross-origin URLs whose `fetch()` and XHR requests carry `traceparent`. See [Connect browser and backend traces](#connect-browser-and-backend-traces). |
| `tracing.sampleRate`                   | `number`                  | `1`     | Fraction of sessions whose traces are exported (`0` to `1`). Error spans always export. See [Sampling](#sampling).                                      |
| `tracing.captureHeaders`               | `{ request?, response? }` | none    | Header names to record on `fetch`/XHR spans. See [Request and response detail](#request-and-response-detail).                                           |
| `tracing.longFrames`                   | `boolean`                 | `false` | Span main-thread frames of 100 ms or more. See [Jank](#jank).                                                                                           |
| `tracing.slowInteractions`             | `boolean`                 | `false` | Span interactions of 200 ms or more. See [Jank](#jank).                                                                                                 |
| `webVitals`                            | `boolean`                 | `true`  | Report Core Web Vitals. See [Web Vitals](#web-vitals).                                                                                                  |

### Errors, logs & browser reports

| Option                     | Type                                                     | Default                                   | Description                                                                                                                        |
| -------------------------- | -------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `tracing.captureErrors`    | `boolean`                                                | `true`                                    | Record uncaught errors and unhandled promise rejections as error spans.                                                            |
| `errors`                   | `object`                                                 | see [Filtering errors](#filtering-errors) | `ignore`, `denyUrls`, `allowUrls`, `beforeCapture`, `defaultFilters`, `captureHttpStatus`, and `ignoreNetworkFailuresFor`.         |
| `breadcrumbs`              | `boolean`                                                | `true`                                    | Keep recent clicks, inputs, navigations, and console lines and attach them to errors. See [Breadcrumbs](#breadcrumbs).             |
| `logs.captureConsole`      | `Array<"debug" \| "log" \| "info" \| "warn" \| "error">` | `[]`                                      | Console levels sent as logs as they happen. See [Logs](#logs).                                                                     |
| `reporting.csp`            | `boolean`                                                | `true`                                    | Content Security Policy violations as logs. See [Browser reports](#browser-reports).                                               |
| `reporting.browserReports` | `boolean`                                                | `false`                                   | Browser deprecation and intervention reports as logs.                                                                              |

### Session replay

| Option                     | Type                   | Default | Description                                                                                                                               |
| -------------------------- | ---------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `replay.enabled`           | `boolean`              | `true`  | Enable session recording. Setting `false` still sends page views, sessions, and `track()` events for Web analytics.                       |
| `replay.sampleRate`        | `number`               | `1`     | Fraction of sessions to record (`0` to `1`). See [Sampling](#sampling).                                                                   |
| `replay.onErrorSampleRate` | `number`               | `0`     | Fraction of unsampled sessions that buffer the last minute in memory and upload only on error. See [Replay on error](#replay-on-error).   |
| `replay.canvasFps`         | `number`               | off     | Record `<canvas>` content at this FPS (never with `privacy.maskAllText`).                                                                 |
| `replay.networkBodies`     | `{ urls, maxLength? }` | none    | Keep response bodies, and request bodies when inputs are not masked, for matching URLs in replay. See [Request and response detail](#request-and-response-detail).            |

### Privacy & consent

Full details in [Browser SDK privacy, consent & masking](/docs/session-replay/privacy-and-consent):

| Option                         | Type                                   | Default     | Description                                                                                                       |
| ------------------------------ | -------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `privacy.requireConsent`       | `boolean`                              | `false`     | Capture nothing until `MapleBrowser.setConsent(true)`.                                                            |
| `privacy.persistence`          | `"browser" \| "memory" \| "cookieless"` | `"browser"` | `"memory"` and `"cookieless"` store nothing on the device; `"cookieless"` derives a daily gateway visitor ID.     |
| `privacy.persistVisitorId`     | `boolean`                              | `true`      | Store a persistent visitor ID (`localStorage` + cookie). Turning off deletes any stored ID.                       |
| `privacy.crossSubdomainCookie` | `boolean`                              | `true`      | Scope the visitor-ID cookie to the registered domain so sibling subdomains share one visitor.                     |
| `privacy.cookieDomain`         | `string`                               | probed      | Explicit cookie `Domain=` (no leading dot). `""` forces a host-only cookie.                                       |
| `privacy.maskAllInputs`        | `boolean`                              | `true`      | Mask all `<input>` values in recordings.                                                                          |
| `privacy.maskAllText`          | `boolean`                              | `false`     | Mask all rendered text in recordings and omit click-target text from session events.                              |
| `privacy.sanitizeUrl`          | `(url: string) => string`              | none        | Rewrite every URL before export, after built-in credential redaction.                                             |
| `privacy.captureUserEmail`     | `boolean`                              | `true`      | Store the email passed to `identify()`.                                                                           |
| `privacy.respectDoNotTrack`    | `boolean`                              | `false`     | Treat `navigator.doNotTrack` like Global Privacy Control (suppresses persistent visitor ID).                      |

A fully-specified call:

```ts
MapleBrowser.init({
	ingestKey: "maple_pk_...",
	serviceName: "acme-web",
	environment: "production",
	serviceVersion: "1.4.2",
	user: currentUser ? { id: currentUser.id, email: currentUser.email } : undefined,
	tracing: {
		enabled: true,
		instrumentFetch: true,
		captureErrors: true,
		propagateTraceHeaderCorsUrls: [/^https:\/\/api\.example\.com\//],
	},
	replay: { enabled: true, sampleRate: 1.0 },
	privacy: { maskAllInputs: true, maskAllText: false },
})
```

## Sessions

Every span and replay event the SDK emits carries one **`session.id`** (a `crypto.randomUUID()` v4), created on the first `MapleBrowser.init` call. That shared id is what links a trace to the replay that produced it.

### Storage and continuity

The session is stored in `sessionStorage` under the key `maple.session`, so it **survives reloads within a tab**. `sessionStorage` is per tab, so **each tab or window gets its own session**. When `sessionStorage` is unavailable (for example in some private-browsing modes), the SDK keeps the session in memory for the life of the page.

When a page unloads while it is still sending a replay chunk, the SDK keeps the chunk in `sessionStorage` under `maple.replay.pending`. The next page of the same session in that tab sends it, if that page starts recording within ten minutes.

Revoking consent removes the stored chunk. With `privacy.requireConsent`, the chunk is sent once consent is granted on that next page, unless consent was revoked in between.

Client-side route changes in a single-page app do **not** start a new session. Session boundaries are purely time-based.

### Rotation

A new `session.id` is created when either limit is crossed, whichever comes first:

- **30 minutes idle.** No recorded activity for half an hour rotates the session.
- **24 hours old.** A hard cap on a session's lifetime regardless of activity, so a tab left open for days does not become one giant replay.

Activity is what the visitor does: clicks, typing, scrolling and page changes. A `track()` call counts too. A page that only updates itself, such as an open dashboard, goes idle even while replay is recording, unless it calls `track()` on a timer.

### Start and end metadata

The SDK writes a small session-metadata row at two points:

- an **`active`** row when recording starts (and again on each reload);
- an **`ended`** row when the page is hidden or unloaded. It fires on `visibilitychange` to `hidden` (the reliable "leaving" signal on mobile) and on `pagehide` (tab close or navigation on desktop).

The `ended` row carries the session duration, the click count, and the **trace ids observed during the session**. Maple uses these to link traces and replays, and to fill the user and session columns on the Replays page. The unload write uses `keepalive`, so it survives the page going away.

### Accessing the session id

`init()` returns a handle whose `sessionId` is the active session's id. Use it to correlate Maple sessions with your own backend logs:

```ts
const maple = MapleBrowser.init({
	ingestKey: "maple_pk_...",
	serviceName: "acme-web",
})

// for example, forward it on your own requests
fetch("/api/checkout", { headers: { "x-maple-session": maple.sessionId } })
```

Read `maple.sessionId` for each request instead of copying it once: a session that goes idle or gets too old is replaced by a new one, and the id is empty until consent when `requireConsent` is on.

`init()` is idempotent: calling it again returns the same live handle. On the server (SSR, no `window`) it returns a no-op handle with an empty `sessionId`.

### Teardown

Call `shutdown()` to upload the final replay chunk and stop tracing and replay. After it resolves, telemetry is stopped and a later `init()` may start a new session. Use it when a single-page app unmounts its telemetry client:

```ts
const maple = MapleBrowser.init({ ingestKey: "maple_pk_...", serviceName: "acme-web" })

// later, on teardown
await maple.shutdown()
```

## Identifying users

Pass `user` to `init()` so replays and traces are tied to a known user. It fills the user columns on the Replays page, and browser-created spans include `user.id`:

```ts
MapleBrowser.init({
	ingestKey: "maple_pk_...",
	serviceName: "acme-web",
	user: {
		id: "user_123",
		email: "ada@acme.com",
		username: "ada",
		groupId: "org_42",
		groupName: "Acme",
		traits: { plan: "pro", signup_month: "2026-01" },
	},
})
```

`groupId` and `groupName` are the company or team the Replays page can group by. `traits` are capped at 24 keys, 64-character keys and 256-character values. The identity is never written to browser storage.

If you do not know the user at init time (for example, the SDK starts before login resolves), leave `user` out and the session starts anonymous. Call `MapleBrowser.identify()` once you know who the user is. It takes the same object, or a bare user id:

```ts
// after the user signs in
MapleBrowser.identify({ id: user.id, email: user.email, groupId: org.id, groupName: org.name })

// after the user signs out
MapleBrowser.identify(null)
```

Each call **replaces** the identity. It does not merge, so a signed-out user's email never carries over to whoever signs in next on a shared device. Future session rows and spans read the latest identity.

`userId` still works as a bare user id, but it is deprecated. Use `user`.

## Capturing errors

With `tracing.captureErrors` on (the default), uncaught errors and unhandled promise rejections are recorded as error spans with status `Error`, which feed the [Errors](/docs/errors/overview) page.

An error your app catches never reaches those global handlers. Report it with `captureException`, for example from a framework error boundary:

```ts
try {
	await submitOrder()
} catch (error) {
	MapleBrowser.captureException(error, {
		name: "checkout.submit_failed", // span name, default "exception"
		attributes: { "order.step": "payment" },
	})
	showErrorToast()
}
```

The same error object is recorded once, even if your code reports it and then rethrows it, or [`traced`](#navigation-and-data-loading-spans) already recorded it. `captureException` accepts any thrown value: strings and plain objects are turned into an `Error`. Up to 30 errors captured before `init()` are queued and flushed once `init()` runs (when `privacy.requireConsent` is `true` without consent yet, or when `tracing.enabled` is `false`, `init()` drains the queue and drops those pre-init errors rather than replaying them later).

A cross-origin script that throws shows up in the browser as a bare "Script error." with no details, and the SDK skips it. Add the `crossorigin` attribute to the script tag to get the real error.

`error.cause` chains and the errors inside an `AggregateError` (up to five) are added to the stack trace as `Caused by:` blocks, after the error's own frames.

### Filtering errors

Filters run before an error is recorded, so a dropped error costs nothing and never opens an issue. They apply to the global handlers and to `captureException`.

```ts
MapleBrowser.init({
	// ...
	errors: {
		ignore: ["ChunkLoadError", /^AbortError: /], // matched against "Name: message"
		denyUrls: [/widgets\.example\.net/], // matched against the top frame's script URL
		allowUrls: [/^https:\/\/app\.example\.com\//], // errors with no stack frames are kept
		beforeCapture: (error, { source, originalError }) => !error.message.includes("401"),
	},
})
```

Errors thrown by browser extensions, the harmless `ResizeObserver loop` notices, the errors Firefox for iOS's injected scripts raise when its `__firefox__` global is missing (`Can't find variable: __firefox__`, `evaluating 'window.__firefox__.…'`), and the `Object Not Found Matching Id:…` rejection Microsoft's link scanner raises when it opens a page are dropped by default. Other errors from scripts a browser injects are still recorded. Set `errors.defaultFilters: false` to keep them.

### Failed HTTP requests

`fetch` and `XMLHttpRequest` spans follow the OpenTelemetry HTTP conventions for client requests: a response with a 4xx or 5xx status marks the span as an error, with `error.type` set to the status code (`"404"`, `"503"`). A 5xx opens an issue, grouped by status code. A 4xx with no exception attached is marked `Error` on the trace but does not open an issue.

To count fewer statuses, narrow the list (the default is `[[400, 599]]`). A status left out is not an error:

```ts
errors: {
	captureHttpStatus: [[500, 599], 429]
} // a 404 from a search box is expected here
```

A request that gets no response at all (offline, DNS, CORS, or a timeout from `AbortSignal.timeout()`) is an error. Two kinds of request are not:

- A request your code aborts with its own `AbortController`.
- A request the browser canceled because the page unloaded (including a `location.reload()`), was hidden or went offline while the request was in flight. That span is marked `maple.connection_lost` instead.

Some requests are expected to fail, such as analytics beacons an ad blocker stops. List them and their failures stop counting as errors (a string is an absolute URL prefix, a RegExp is tested against the full URL):

```ts
errors: {
	ignoreNetworkFailuresFor: ["https://www.google-analytics.com"]
}
```

Their spans are kept, marked `maple.network_failure_ignored`. A 4xx or 5xx response from those URLs still counts.

### Breadcrumbs

The SDK keeps the last 50 clicks, inputs, navigations and console lines in memory. Nothing is sent until an error is recorded. Then the trail is sent as OpenTelemetry log records linked to the error, so you see what the user did right before it on the error's trace. Each breadcrumb is sent once. Clicks and inputs are recorded as a short selector (`button#save`), never with input values. Turn it off with `breadcrumbs: false`.

## Connect browser and backend traces

For a request to the same origin as the page, the `fetch()` span sends a W3C `traceparent` header, and your backend's span joins the same trace. For a request to another origin, such as `https://api.example.com` from `https://app.example.com`, the header is not sent unless you list the URL:

```ts
MapleBrowser.init({
	ingestKey: "maple_pk_...",
	serviceName: "acme-web",
	tracing: {
		propagateTraceHeaderCorsUrls: [/^https:\/\/api\.example\.com\//],
	},
})
```

Your API must also allow the header in its CORS configuration. Add `traceparent` to `Access-Control-Allow-Headers` in the preflight response. Without it, the browser blocks the request.

Your backend must be instrumented with OpenTelemetry and read `traceparent`, which every OpenTelemetry HTTP server instrumentation does.

## Logs

`MapleBrowser.logger` writes OpenTelemetry log records, each linked to the span that was active when it was written and to the session:

```ts
MapleBrowser.logger.info("checkout started", { "cart.items": 3 })
MapleBrowser.logger.error("payment declined", { "payment.provider": "card" })
```

To send console output as logs, list the levels: `logs: { captureConsole: ["warn", "error"] }`. Calls before `init()` are queued.

## Web Vitals

LCP, CLS, INP, FCP and TTFB are reported as OpenTelemetry log events named `browser.web_vital`, with the `browser.web_vital.name`, `value`, `delta`, `rating`, `id` and `navigation_type` attributes from the OpenTelemetry browser conventions, plus `url.path`. Each is linked to the page load's trace when you use [navigation spans](#navigation-and-data-loading-spans). CLS, INP and LCP are final when the page is hidden, so they arrive then. Turn them off with `webVitals: false`.

## Jank

Two opt-in options show where the main thread got stuck:

```ts
tracing: { longFrames: true, slowInteractions: true }
```

- `longFrames` records every frame of 100ms or more as a `longAnimationFrame` span, with the script that ran longest (file, function and what invoked it, such as `BUTTON#save.onclick`). Browsers without the Long Animation Frames API record `longtask` spans instead.
- `slowInteractions` records every interaction of 200ms or more as an `interaction click` (or `keydown`, ...) span, split into input delay, processing and presentation time, with the element that was used.

Both nest under the open navigation span, and include what happened before the SDK finished loading.

## Request and response detail

List the headers to record on `fetch` and XHR spans:

```ts
tracing: { captureHeaders: { request: ["x-request-id"], response: ["x-cache", "server-timing"] } }
```

They are stored as `http.request.header.<name>` and `http.response.header.<name>`. `authorization`, `proxy-authorization`, `cookie` and `set-cookie` are never recorded, even when listed. XHR spans get response headers only, and a cross-origin response only exposes the headers its server lists in `Access-Control-Expose-Headers`.

Response bodies can be kept in the session replay's network events, for the URLs you list only:

```ts
replay: {
	networkBodies: {
		urls: [/^https:\/\/api\.example\.com\/checkout/]
	}
}
```

Request bodies carry what people type, so they are kept only with `privacy.maskAllInputs: false`, and only when passed as a string: not `FormData`, a `Blob`, a stream or the body of a `Request` object. Only text and JSON bodies are kept, cut to `maxLength` characters (1,000 by default, which is also the most Maple stores). Nothing is kept with `privacy.maskAllText`. Bodies can contain personal data, so list only endpoints whose payloads you are allowed to record.

## Browser reports

Content Security Policy violations are sent as `maple.browser.csp_violation` warning logs, with the directive, the blocked URL and, when known, the script location. Set `reporting.browserReports: true` to also get the browser's deprecation and intervention reports. These are logs, not errors, so they never open an issue. Each kind of report is sent once per page.

## Navigation and data-loading spans

Three calls turn one click into one trace: a navigation span, the data-loading spans under it, the `fetch()` spans those make, and the backend spans behind them. Call them from your router's hooks, or follow a dedicated [Frontend tracing guide](/docs/frontend) for Next.js, React Router, TanStack, Vue/Nuxt, SvelteKit, Angular, or Astro.

```ts
// the router starts a navigation
MapleBrowser.startNavigation(location.pathname)

// a route's data loading
const project = await MapleBrowser.traced("loader /projects/:id", () => fetchProject(id), {
	isFailure: (error) => !isRedirect(error), // control-flow throws aren't failures
})

// the new route is ready: pass its template, not the concrete URL
MapleBrowser.endNavigation("/projects/:id")
```

- `startNavigation(path)` opens a `pageload` span on the first call and a `navigate` span on every later one, with the path as `url.path`. A navigation still open is ended with `maple.navigation.interrupted: true`. The page load joins the server render's trace when the document response has a `Server-Timing: traceparent;desc="…"` entry or the page has a `<meta name="traceparent">` tag.
- The page load starts at the browser's navigation start, and once the page has loaded it gets child spans for fetching the HTML (`documentFetch`, with `dns`, `connect`, `request` and `response` under it), `domProcessing` and `loadEvent`.
- `endNavigation(route?)` renames the span to `navigate <route>` (or `pageload <route>`) and ends it. It does nothing when no navigation is open.
- `traced(name, fn, options?)` runs `fn` in a span under the open navigation and returns its result unchanged. A throw is recorded on the span, marks it `Error`, and is rethrown; `isFailure` returning `false` leaves the span `Ok`. An error `traced` recorded isn't reported again by `captureException` or the global handlers.

Using React Router or TanStack Router? `instrumentReactRouter` and `instrumentTanStackRouter` from `@maple-dev/browser/react` make these calls for you. See [React](#react).

The browser has no async context, so only the requests that `fn` starts before its first `await` nest under its span. Start independent requests together, with `Promise.all`.

All three do nothing on the server, before `init()`, with tracing disabled or before consent is granted. In those cases `traced` only runs `fn`. A page load that happened before consent isn't traced later: the next navigation is a `navigate` span. Leaving the page or calling `shutdown()` ends an open navigation as interrupted, so it still exports.

## Custom events

`track(name, props)` records a product event against the current session. It appears inline in the session transcript next to the clicks and network calls around it, and counts as a [product event](/docs/product-events/overview).

```ts
MapleBrowser.track("checkout_completed", { plan: "pro", seats: 12 })
```

Names are capped at 128 characters. Props are capped at 32 keys, 64-character keys, 1024-character values and 8 KB in total. Values are converted to strings (`Date` to ISO, objects to JSON; `null`, `undefined` and functions are dropped). Calls before `init()` finishes are queued, and `track()` never throws.

Every session event, page views and `track()` calls alike, carries the person it belongs to: the visitor id, plus the `id` and `groupId` from `identify()`. That identity lets a funnel follow one person from an anonymous marketing visit through sign-in, and lets browser events line up with the same user's [server-side events](/docs/sdks/effect-server#server-side-track).

Identity is resolved when the batch is sent, so an `identify()` shortly after `init()` still lands on the first page view. The visitor id is empty when the visitor cookie is off (consent not granted, Global Privacy Control, `persistVisitorId: false`). Events from older SDK builds arrive with no identity.

## Consent

Set `privacy.requireConsent: true` to hold capture until the user accepts your consent banner, then call `MapleBrowser.setConsent(true)`. For consent banners, **memory-only** and **cookieless** persistence modes, Global Privacy Control, and cross-subdomain visitor cookies, see [Browser SDK privacy, consent & masking](/docs/session-replay/privacy-and-consent).

## Privacy and masking

`privacy.maskAllInputs` is **on by default**, credential-shaped URL parameters are scrubbed automatically, and `data-rr-block` / `.rr-block` blocks sensitive subtrees. For masking rules, `maskAllText`, and custom `privacy.sanitizeUrl` redaction, see [Browser SDK privacy, consent & masking](/docs/session-replay/privacy-and-consent#privacy-and-masking).

## Sampling

To record only a fraction of sessions, set `replay.sampleRate` between `0` and `1`. For example, `0.1` records about 10% of sessions. Tracing is not affected.

```ts
MapleBrowser.init({
	ingestKey: "maple_pk_...",
	serviceName: "acme-web",
	replay: { sampleRate: 0.1 },
})
```

A value outside `0` to `1` is clamped, with a console warning.

`tracing.sampleRate` samples traces the same way. The decision is made once per session, so a sampled session keeps all of its traces and its replay never links to a missing one. Errors reported as their own spans (uncaught errors, unhandled rejections, `captureException` and failures inside `traced()`) are always sent. Failed request spans follow the session's sampling like any other span. Sampled traces carry their sampling rate so request counts in Maple stay accurate.

### Replay on error

`replay.onErrorSampleRate` covers the sessions `replay.sampleRate` leaves out. Those sessions record into memory only, keeping roughly the last minute, and upload nothing. When an error is recorded, the buffered minute is uploaded and the rest of the session is recorded normally, including its later page loads.

```ts
replay: { sampleRate: 0.05, onErrorSampleRate: 1 } // 5% of sessions, plus every session with an error
```

These sessions download the recorder like recorded ones, and keep up to 4 MB in memory.

## Offline

The SDK retries a failed send for a few seconds. With `transport: { offline: true }`, a batch of spans or logs that still could not be sent is kept in IndexedDB and sent again when the browser is back online or on the next page load. At most 100 batches are kept, for up to 24 hours, and revoking consent deletes them.

## Session size limit

A single session records at most **1 GiB** of decompressed replay data. Past that, the recording is cut at a chunk boundary: earlier chunks stay playable, later ones are dropped, and the session is still listed with its metadata and linked traces.

Normal sessions are far below this. The limit stops a runaway recording, which in practice means canvas capture, unmasked media, or a page whose DOM changes continuously. `replay.sampleRate` does not help here, because it drops whole sessions. Mask or block the noisy subtree instead.

## Framework setup

For full framework guides—including route-template navigation spans, data loaders, error boundaries, source maps, and SSR trace joining—follow the guide for your framework:

- [Next.js (App Router)](/docs/frontend/nextjs)
- [React Router](/docs/frontend/react-router)
- [TanStack Router & Start](/docs/frontend/tanstack)
- [Vue & Nuxt](/docs/frontend/vue)
- [SvelteKit](/docs/frontend/sveltekit)
- [Angular](/docs/frontend/angular)
- [Astro](/docs/frontend/astro)
- [Other SPA / MPA frameworks](/docs/frontend/other)

### Plain HTML

```html
<script type="module">
	import { MapleBrowser } from "https://esm.sh/@maple-dev/browser"

	MapleBrowser.init({
		ingestKey: "maple_pk_...",
		serviceName: "acme-web",
	})
</script>
```

### React

`@maple-dev/browser/react` provides `MapleErrorBoundary`, React 19's `mapleReactErrorHandler()`, and router helpers (`instrumentReactRouter`, `instrumentTanStackRouter`):

```tsx
import { createRoot } from "react-dom/client"
import { mapleReactErrorHandler, MapleErrorBoundary } from "@maple-dev/browser/react"

createRoot(document.getElementById("root")!, {
	onCaughtError: mapleReactErrorHandler(),
	onUncaughtError: mapleReactErrorHandler(),
}).render(
	<MapleErrorBoundary fallback={({ reset }) => <button onClick={reset}>Try again</button>}>
		<App />
	</MapleErrorBoundary>,
)
```

For full React Router and TanStack Router setup (including loaders and SSR), see [React Router](/docs/frontend/react-router) and [TanStack Router & Start](/docs/frontend/tanstack).

## Verify

Load a page with the SDK installed, click around for a few seconds, then leave the tab.

1. Open **Traces** and filter by your `serviceName`. The page's `fetch()` spans appear within about a minute.
2. Open **Replays**. The session appears in the list. Open it to play the recording.
3. If you set `propagateTraceHeaderCorsUrls`, open a `fetch()` span in **Traces**. Your backend's span is in the same trace.

## Troubleshooting

- **Nothing arrives, and requests to the ingest endpoint return `401`.** The ingest key is wrong, or it belongs to the other region. EU keys need `region: "eu"`. Also confirm you used a public key (`maple_pk_…`), not a private key (`maple_sk_…`).
- **Requests are blocked by CSP or ad blockers.** Add `https://ingest.maple.dev` (or `https://ingest.eu.maple.dev`) to `connect-src` in your Content Security Policy. To avoid ad-blocker interference, proxy ingest through your own domain and pass it as `endpoint`.
- **No replay, but traces arrive.** Check `replay.enabled` and `replay.sampleRate`, and whether `requireConsent` is on without a `setConsent(true)` call.
- **Cross-origin API calls fail after adding `propagateTraceHeaderCorsUrls`.** The API's CORS preflight does not allow `traceparent`. Add `traceparent` (and `tracestate`) to `Access-Control-Allow-Headers`.
- **Browser and backend spans are in separate traces.** The API origin is not in `propagateTraceHeaderCorsUrls`, or the backend does not read `traceparent`.
- **Each error appears twice.** Another tool on the page also handles uncaught errors and reports them to Maple. Set `tracing.captureErrors: false` so only one of them does.
- **Duplicate network spans.** Another tracer, such as the Effect client SDK, also instruments `fetch`. Set `tracing.instrumentFetch: false`.

## Notes

- Replay recordings are stored as compressed blobs. Only small, queryable metadata is indexed, and playback streams the blobs through signed URLs.
- The SDK is browser-only and best-effort. Telemetry network failures never surface to your application.

## Next steps

- [Privacy, consent & masking](/docs/session-replay/privacy-and-consent): consent banners, cookieless/memory-only modes, DOM masking, and URL scrubbing.
- [Frontend tracing](/docs/frontend): navigation, data-loading, and error spans for your framework, linked to your backend.
- [Replays](/docs/session-replay/replays): find and play back sessions.
- [Product events](/docs/product-events/overview): funnels on `track()` and server-side events.
- [Web analytics](/docs/product-events/web-analytics): visitors, pages, and referrers from the same SDK.
