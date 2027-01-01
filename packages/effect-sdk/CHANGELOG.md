# @maple-dev/effect-sdk

## 0.20.0

### Minor Changes

- 4a74d34: `MapleFlush.make` from `/client` takes `errors`, to choose which captured errors become issues: `ignore`, `allowUrls`, `denyUrls`, `beforeCapture` and `defaultFilters`, as in `@maple-dev/browser`. They apply to uncaught errors, unhandled rejections and `captureException`, which now also skips errors thrown from browser extensions.

### Patch Changes

- 80c8a7d: The default error filters also drop the `Object Not Found Matching Id:…, MethodName:…, ParamCount:…` rejection that Microsoft's link scanner (Outlook Safe Links) raises when it opens a page.
- 4d5234b: The browser client redacts credentials in the URL of HTTP client spans, and applies `privacy.sanitizeUrl` to it.
- 4a74d34: `MapleEvents` now warns when more than 1,000 events wait to be sent and it drops the oldest. Until now a fast backfill lost events without a word.
- f7106a6: `MapleFlush.make` on the server accepts `repositoryUrl`, like `Maple.layer` and the Cloudflare preset.
- f7106a6: `track()` with an invalid `timestamp` drops the event with a console warning instead of throwing into the caller.
- f3b3848: The "export queue full" warning of the Cloudflare, browser and `MapleFlush` presets no longer recommends `maxQueueSize`, an option they do not have.
- dbcb4b2: `MapleEvents` now warns when Maple stores fewer events than it was sent, and says why events are dropped: a name longer than 128 bytes or one starting with `$` that Maple does not support, or a `timestamp` more than 30 days old or a day ahead. Until now a backfill of older events looked like it had worked.
- 16b8cb7: Session replay network events: a reused `XMLHttpRequest` no longer records a response under the URL of the request before it, and a request that started before consent was withdrawn is never recorded after consent is granted again.
- 4d5234b: Going back to a page the browser kept in memory counts as a page view, and that page is the exit page again.
- 96df052: `MapleEvents` gives up on an ingest endpoint that has not answered after 15 seconds, so it no longer blocks later flushes or `dispose()`. A `flush` its caller cancels or times out still posts the events it took.

## 0.19.1

### Patch Changes

- 7bb9d8a: Effect UI: in a background tab, a Command waiting for a frame no longer holds the page load or navigation open to the 30s cap. A hidden tab paints no frame, so a Command waiting for one (a toast's enter, a transition) never ended and kept the navigation running, marked `maple.navigation.interrupted`. While the page is hidden, a Command now holds a navigation only once it has started traced work (a fetch or any other span); queries and other traced work still hold it, and can still reach the cap. A navigation the page was hidden during carries `maple.navigation.hidden: true`, and a capped one names the traced children that still held it in `maple.navigation.pending`. Names matching `dropSpanNames` or under `dropSpanSubtrees` are left out, no names are copied when a `dropSpan` predicate is set, and Commands with no traced work yet are only counted in `maple.navigation.pending_commands`.

## 0.19.0

### Minor Changes

- a51d6ec: The browser `Maple.layer` now runs the same engine as `MapleFlush.make`, scoped to the layer. It sends pending telemetry when the tab is hidden or closes, which the old layer did not, so the last seconds of a session are no longer lost. It still leaves the page's global error handlers and Web Vitals alone, and `OtlpExporter.Flusher` still flushes it.

    - With `privacy.requireConsent`, metrics are now exported after the grant, counting only what was recorded since. A span that started before the grant is still never exported.
    - `tracerExportInterval` and `loggerExportInterval` set one send interval (the shorter wins, default 5s). `shutdownTimeout` bounds the final flush.
    - `maxBatchSize`, `maxQueueSize` and `metricsExportInterval` are deprecated and ignored: requests carry at most 1000 items, buffers hold 10,000 per signal, and metrics go out with spans and logs.

- 282f7ba: Detect `VERCEL_ENV` and `NODE_ENV` before falling back to `"development"` when resolving `deployment.environment.name` (priority: `MAPLE_ENVIRONMENT` > `RAILWAY_ENVIRONMENT_NAME` > `DEPLOYMENT_ENV` > `VERCEL_ENV` > `NODE_ENV` > `"development"`). Deployments that set `NODE_ENV=production` without any of those higher-priority environment variables — and without an explicit `deployment.environment.name` resource attribute — now report `"production"` instead of `"development"`; set `MAPLE_ENVIRONMENT=development` to keep the previous label.
- 7c967c4: The flushable presets (`MapleFlush.make`, the Cloudflare `make`) no longer let one refused batch block a signal:

    - A 413 halves the request until only the oversized items are dropped; the rest still arrive.
    - Any other permanent 4xx (not 408 or 429) drops the batch instead of retrying it ahead of newer telemetry forever. It is logged once per status.
    - A `Retry-After` on a 429 or 5xx sets the cooldown (bounded to 1s..10min) instead of the fixed 60s.
    - Requests carry at most 1000 items.

    `onDrop` is now accepted by `MapleFlush.make` (server and client) and the Cloudflare `make`, and reports spans or log records dropped because a buffer was full or the endpoint refused them. Every `ExportDrop` now carries a `reason`, `"queue_full"` or `"rejected"`. A throwing `onDrop` no longer escapes into the export.

- bab6a63: Add head sampling, more OpenTelemetry environment variables and baggage attributes. All of it is opt-in: with no new option or variable set, the SDK exports what it did before.

    - `traceSampleRate` on `Maple.layer`, `MapleFlush.make` and the Cloudflare `make`: the share of new traces to export, `0` to `1`. The decision is made from the trace id where a trace starts, and a span that joins a trace follows that trace's decision. Kept traces carry the W3C threshold (`tracestate: ot=th:...`), so Maple weights them by the inverse of the rate.
    - `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG` set the same sampler on `Maple.layer` and `MapleFlush.make` when the option is not passed (`always_on`, `always_off`, `traceidratio` and their `parentbased_` forms).
    - `OTEL_EXPORTER_OTLP_HEADERS` adds headers to the trace, log, metric and profile export requests when `OTEL_EXPORTER_OTLP_ENDPOINT` is the endpoint in use. They are ignored for any other endpoint, so a credential set for another backend is never sent to Maple. The SDK's own headers win, and an ingest key replaces an `Authorization` entry.
    - `baggageAttributes` on every preset: an allowlist of W3C Baggage keys copied onto each span as attributes. On a server they are read from the `baggage` header of the request being served; baggage set through Effect's `HttpTraceContext.CurrentBaggage` (effect 4.1.8 or later) wins. Off by default.

- 55821ce: Add `Maple.profilingLayer()` for Node.js and Bun. It exports CPU profiles and links samples to spans from your existing Effect tracer while preserving its context hook. Use `Maple.profilingLayer({ serviceName: "my-app" }).pipe(Layer.provideMerge(MyTracerLive))` to keep your current OpenTelemetry provider and exporters.

### Patch Changes

- 4f5589f: Apply the existing length limits to bigint values sent by JavaScript callers. Identity traits keep up to 256 decimal characters and event properties keep up to 1,024.
- 2326ab7: Observable metrics registered with `Metric.registerUnsafe` now export from `MapleFlush.make` and the Cloudflare `make`. Effect's snapshot read them, but the presets dropped them because they never record an update. A sealed buffer reads them once, and never before consent.
- 1b02280: `MapleFlush.make` and the Cloudflare `make` now encode metrics the way `Maple.layer` (Effect's `OtlpMetrics`) does, so the same metric reads the same in Maple whichever preset sent it:

    - Metrics carry their unit (`unit` / `time_unit` attributes, mapped to `ms`, `s`, `By` and so on) and a `startTimeUnixNano` from when the SDK started.
    - Bigint counters and gauges export as integers, exact past 2^53, instead of doubles.
    - Series of one metric are data points of one OTLP metric rather than repeated metrics.
    - A frequency metric names its value with the `key` attribute, as Effect does (it was `value`).
    - Bigint resource attributes are no longer rounded, and `NaN` or `Infinity` values are sent as OTLP/JSON strings instead of `null`.

- c5f0085: Keep queued spans, logs and retries from crossing a consent withdrawal. The Effect client also honors consent requirements enabled later by another Maple SDK on the page. Its background exporter drops records timestamped in the millisecond of a new grant because their timestamps alone cannot establish consent.

    Browser shutdown now releases only the OpenTelemetry registrations Maple installed and closes the exporter even if the final batch fails.

    The Effect SDK now uses the configured Effect clock for server event timestamps, warning cooldowns and CPU profile start times.

## 0.18.0

### Minor Changes

- 6d3cab7: Effect UI: Command spans now say how the Command ended and what started it. `maple.effect_ui.command.outcome` is `Completed`, `Interrupted` (with `maple.effect_ui.command.interrupt_reason`, e.g. `switch` when a newer run replaced it) or `Failed`; `maple.effect_ui.command.result` names the message it sent back; `maple.effect_ui.command.wait` and `maple.effect_ui.command.outstanding` record a wait for refetches; `maple.effect_ui.source` and `maple.effect_ui.source_name` say where the issuing message came from (a `click`, another Command, a query). The messages a Command sends are events on its span, and other messages during a page load or navigation are events on that span, at most 50 per span. Only message tags, names and components are recorded, never message contents, models or props. A Command span now exports once the runtime logs its end, at its own end time.
- de6ecda: `@maple-dev/effect-sdk/effect-ui` now imports Effect UI from `effect/ui`, which ships in `effect` 4.2. Drop the `@effect/ui` preview package and upgrade `effect` to 4.2 or later to use this entry; the other entries still work with `effect` 4.1.6.

### Patch Changes

- 4d8088d: Effect UI: a stream query no longer holds a page load or navigation open. Its span lasts as long as its stream, so a page with a stream query open (a theme, a sync engine's subscription) kept its navigation running until the 30s cap, marked `maple.navigation.interrupted`. The query now lets go of the navigation once its first value reaches the page, and the navigation ends when its other children go quiet. The stream's span is unchanged and still exports when the stream closes.

## 0.17.2

### Patch Changes

- 6794ee4: The default error filters also drop failures of the scripts Firefox for iOS injects into pages (the engine's errors for its missing `__firefox__` global).
- 0f0d253: Effect UI: Command and query spans started during a page load or navigation are its children again, so `pageload <Route>` and `navigate <Route>` spans export with their real duration. Effect UI starts every such span with `root: true`, which the navigation tracer used to skip.

## 0.17.1

### Patch Changes

- edb4a4c: `dispose()` on the flushable presets now sends what a failed flush left in its 60s cooldown, and the spans, logs and metrics that land while its POST is in flight. `MapleEvents` sends its last batch in `maxBatchSize` chunks when its scope closes and refuses `track` afterwards.
- c50dd39: Stopping the Effect SDK client session no longer drops events emitted while the final flush is in flight; they queue for the next session's sink, as in the browser SDK.
- c50dd39: A session that rotates while the tab is hidden (for example on a background span after the idle timeout) now starts paused: it posts an `ended` row and stops capture at the idle timeout instead of posting `active` and arming a heartbeat that never gets an `ended` row. When that paused run stops (tab close, idle timeout or another rotation), it posts one more `ended` row if its trace ids or counts changed since, so traces from later background spans stay linked to the session.

## 0.17.0

### Minor Changes

- 01a97f2: `Maple.layer` (server and browser) takes `maxQueueSize` and `onDrop`. Since Effect 4.1.6 the OTLP exporter holds at most 2048 spans and 2048 log records waiting to export (or `maxBatchSize`, if larger) and drops new ones past that, which happens while the ingest endpoint is unreachable or slower than the app. `maxQueueSize` changes the limit, and `onDrop` receives `{ signal, count, total }` for each drop. Without `onDrop` the SDK now warns on `console` when a signal's dropped total reaches 1, 10, 100 and so on, where before the drops were silent. The `effect` peer floor rises to 4.1.6, the first release whose exporter reads these options. The `ExportDrop` type is exported from `@maple-dev/effect-sdk/server` and `/client`.

## 0.16.0

### Minor Changes

- a49f40c: New `privacy.persistence: "cookieless"` mode. Like `"memory"`, the SDK stores nothing on the device (no cookies, Web Storage or IndexedDB). Unlike `"memory"`, unique visitors are still counted: the ingest gateway derives a visitor id that changes every UTC day, from a salt it deletes after two days. Unique visitors are counted within a day, not across days, and new vs returning is unavailable. Consent under `requireConsent`, Global Privacy Control, `respectDoNotTrack` with Do Not Track, and `persistVisitorId: false` still turn the visitor id off. If two SDKs on a page set different modes, `"memory"` wins.
- 7601363: `MapleEvents` writes user and account properties. Any `track()` call takes `set`, `setOnce` and `unset` for the user and `groupSet`, `groupSetOnce` and `groupUnset` for the account, and two new calls send them on their own: `identify(userId, { set, setOnce, unset, visitorId })` and `groupIdentify(groupId, properties)`. Passing `visitorId` to `identify` links the device to the user, so their events before sign-in count as theirs.

### Patch Changes

- 0aec646: The SDK no longer depends on `std-env`: runtime and hosting provider detection for the `cloud.*`, `faas.*`, `process.runtime.*` and `os.type` resource attributes is built in, with the same rules and results. Environment variables are read only as detection needs them, and one that cannot be read (for example denied by Deno's `--deny-env`) counts as unset instead of failing telemetry startup. The package now has no runtime dependencies besides its `effect` peer.

## 0.15.0

### Minor Changes

- e604502: Continuous CPU profiling for Node and Bun. `Maple.layer({ profiling: true })` runs the runtime's
  sampling profiler with no native addon and exports OTLP profiles every window. Each sample is
  linked to the span that was running, so a span can show its own flame graph. Off by default; a
  runtime without a profiler (Cloudflare Workers) logs one warning and runs without it.
- b7842dd: `MapleFlush.make({ profiling: true })` runs the continuous CPU profiler too, on the same endpoint
  and key as its flushes, and starts no second profiler when its `layer` is built again while one
  runs. An inspector that takes a session and never answers no longer holds the app's startup up:
  after 5 seconds profiling turns off with one warning.

### Patch Changes

- 817980c: Session replay and session events stop sending to an endpoint that answers 404 (one without those routes, such as an older Maple Local) instead of retrying on every flush for the rest of the page.
- dcb4277: `MapleFoldkit.make`: a `routeName` result names the navigation span as is. It no longer goes
  through `privacy.sanitizeUrl`, which turned a label like `Home` into `[url]` when the sanitizer
  rejects anything that is not a URL. Without `routeName`, the path fallback is still sanitized.

## 0.14.1

### Patch Changes

- c022d7f: Network capture no longer rejects a `fetch` call that succeeded:

    - `fetch` accepts anything it can stringify, such as `fetch(window.location)` or a `URL` from another frame. Capture read a `url` property those values do not have, threw after the response had arrived, and the app's `await fetch(...)` rejected with a `TypeError`. The URL is now read the way `fetch` reads it.
    - A request that does not ask for `keepalive` no longer has its body encoded just to measure it.

- 613df48: Session replay no longer changes how a page's own stylesheet calls fail, and benign browser notices no longer count as session errors:

    - A page whose code calls `insertRule` (or `deleteRule`, `replace`, `replaceSync`, `setProperty`, `removeProperty`) with something the browser rejects gets the browser's exception again. While a recording ran, the call returned `undefined` instead of throwing and the console showed `[maple] session replay recording failed`. CSS-in-JS libraries that insert vendor-prefixed rules and rely on catching the error hit this on every page load. The recording itself was not interrupted.
    - The `ResizeObserver loop` notices and errors thrown by browser extensions are no longer recorded as session errors, so they stop counting toward a session's error total and its "has errors" filter. These are the default error filters that already keep them out of issues; `errors: { defaultFilters: false }` in `@maple-dev/browser` keeps them in both.

- 58c2b10: Capture no longer changes what the app sees, and both SDKs agree on one page:

    - Network capture cannot reject a `fetch` that succeeded. Anything capture throws after the response arrived (a URL filter, a body pattern, reading the body in the background) is dropped, the app gets the real response, and a failed request still rejects with its own error. An XHR's `loadend` bookkeeping can no longer raise an uncaught error on the page.
    - Session events carry the time, page URL and trace id of the moment they happened. Clicks, inputs, errors, navigations, console and network events were stamped when the batch was sent, up to a minute later: a click that navigated was attributed to the destination page, and the trace id was almost always empty.
    - `MapleBrowser.init()` with no argument starts on defaults and warns about the missing `serviceName` instead of throwing. If startup throws, `init()` warns, undoes what had started and returns a handle that does nothing, so telemetry cannot take the app's entrypoint down.
    - With `@maple-dev/browser` and the Effect client on one page, an uncaught error is recorded once and web vitals are reported by one of the two. The Effect client now uses the page-wide error claim and the `webVitals` lease, and tells the page's error listeners (breadcrumbs, replay on error) about the errors it records.
    - The Effect client records no replay for crawlers, as `@maple-dev/browser` already did. They still get a session row and events.
    - The Effect client removes its `privacy.sanitizeUrl` when it stops, so a remount no longer stacks a second copy, and it stops capturing when another Maple SDK on the page turns `privacy.requireConsent` on later.
    - `Maple.layer` (client and server) sends the `x-maple-sdk` header like the other presets; the server layer also names itself in `user-agent`.
    - The session record is no longer JSON-parsed and validated for every span and replay input event: while the stored string is unchanged, the record parsed last time is reused.

- 04fd697: A failed export no longer fills the console:

    - When an export failed (for example a browser's tracking protection blocking the ingest request), the SDK printed `flush skipped (cooldown ...)` on every flush tick of the 60s cooldown, per signal, and `flush failed` again after every failed retry. A blocked endpoint produced about 24 lines a minute for the whole session. Skipped flushes now print nothing, an outage is logged once per signal, and one `flush recovered` line follows when export works again. Buffering, restore and the 60s cooldown are unchanged.
    - Console capture (session replay, breadcrumbs and `logs.captureConsole`) no longer records the SDKs' own `[maple]` and `[MapleClientSDK]` diagnostics as the app's console output, so an export failure is not counted as a session error.

## 0.14.0

### Minor Changes

- a9720c2: Foldkit navigation spans no longer stretch to many minutes:

    - Navigation and pageload timestamps now use the same clock as Effect's spans. After the computer slept, a navigation used to start up to hours before the Commands it caused, so `navigate <route>` spans lasted as long as the sleep.
    - A navigation never ends more than 30 seconds after it started, even when the background tab fired the cap late or a Command ended later. Spans cut at the cap carry `maple.navigation.interrupted: true`.

    New `webVitals` option on `MapleFlush.make` and `MapleFoldkit.make` (default `false`): reports LCP, CLS, INP, FCP and TTFB as `browser.web_vital` log events, loaded in a code-split chunk. In Foldkit apps they link to the `pageload` span.

### Patch Changes

- 82843de: Browser SDK fixes from a correctness review:

    - `tracing.sampleRate` below 1 no longer adds a `tracestate` header to cross-origin requests, so an API that allows only `traceparent` in CORS keeps working (another vendor's trace-state members, when present, are still sent). Same-origin requests still carry it, so their server spans keep their sampling weight; server spans behind a cross-origin API are now weighted 1×.
    - A string in `tracing.propagateTraceHeaderCorsUrls` is now a URL prefix (`"https://api.example.com"` covers every path on that origin). Before, it had to equal the whole request URL, so it almost never matched.
    - A fetch that got no response no longer reports `http.response.status_code: 0`; the HTTP semantic conventions leave the key off.
    - A session that rotated while the previous session's event sink was still live now counts its errors and clicks from zero, instead of hiding as many as the previous session had.
    - Effect client: the page URL and script path on uncaught-error spans are redacted like every other URL, and a standalone session keeps at most 200 trace ids so its final row still fits the unload budget.

- 83e69e9: Read `service.name` and `service.version` from `OTEL_RESOURCE_ATTRIBUTES` when no explicit name or version is set, instead of reporting the service as `unknown`. An explicit `attributes` entry beats the environment, and each key is exported once. All-digit versions such as date build numbers are no longer stamped as `vcs.ref.head.revision`.
- a8506ba: Lifecycle fixes for session replay and the flushable presets:

    - Session replay uploads one chunk at a time. A chunk is cut only after the previous one is answered, so a lost chunk can no longer leave a later stored chunk that depends on a snapshot ingest never received. A page going away still sends its last chunk at once.
    - Effect client: flushes on a hidden tab and on `pagehide` join the queue every other flush uses. They still start at once, alongside a flush already in flight, and any flush called after them now waits for them instead of running over them.
    - Effect client and server `MapleFlush`: `dispose()` now ends the preset. `flush()` calls from the moment `dispose()` starts send nothing, and what is recorded through `layer` during or after the final flush, or what that flush failed to send, is dropped. A second `dispose()` returns the first one's promise instead of flushing and stopping the session again.

## 0.13.1

### Patch Changes

- 1c7c733: The server SDK now reports the `process.runtime.version` resource attribute next to `process.runtime.name`: the Node.js version on Node, `process.versions.bun` on Bun and `Deno.version.deno` on Deno. Cloudflare Workers and other edge runtimes have no meaningful runtime version and leave it unset.

## 0.13.0

### Minor Changes

- 41da0c2: The Cloudflare preset and `MapleFlush.make` export without an ingest key when the endpoint is not Maple's hosted ingest, as `Maple.layer` already does. A Worker or flushable pointed at a local `maple start` or a self-hosted collector no longer needs a placeholder key. Keyless against the hosted ingest, including with nothing configured, still runs in no-op mode, and its notice now also suggests pointing `MAPLE_ENDPOINT` at your own collector.

### Patch Changes

- 534647e: Session replay keeps the last moments of a visit. A chunk recorded as the page goes away is sent before the page is torn down when it fits the unload size limit (24 KiB), so a short visit now has a recording and a session keeps its final seconds. A larger final chunk is still kept in the tab and sent by the next page load of the site. Replay also survives a failed upload (the next chunk starts from a fresh snapshot), records without `CompressionStream`, keeps recording across a tab switch without a new full snapshot, and stops once a session hits its size cap instead of retrying on every page load.

    Privacy: hidden inputs, card-number and one-time-code fields are always masked in replays, even with `maskAllInputs: false`. Click events no longer include text from blocked (`data-rr-block`) elements, scripts or contenteditable regions. URL redaction also catches camelCase and suffixed credential names (`accessToken`, `auth_token`, `clientSecret`), credentials in the URL's userinfo, unparsable URLs and hash routes without a leading slash. Credential-looking keys are redacted from captured network bodies, and console capture honours `maskAllText`. Under `requireConsent`, a revoke purges the stored visitor id. A `setConsent(false)` on a page that never granted applies after 10 seconds unless `setConsent(true)` follows, so a consent tool that starts at "denied" does not reset the visitor.

    Reliability:
    - `init()` no longer throws on plain-http sites without `crypto.randomUUID`.
    - `identify()` accepts numeric ids.
    - `init()` right after an unfinished `shutdown()` (React StrictMode) returns a working SDK.
    - Text is never cut in the middle of an emoji, which made ingest reject whole batches.
    - The SDK stays out of `fetch`, XHR, history and console wrappers the app installs after it.
    - Session event and replay uploads retry 429 and 5xx with backoff; 401/403 stop that endpoint for the key. Session metadata rows are not retried: each one is superseded by the next.
    - `captureException` and replay-on-error work with tracing turned off.

    Also: `telemetry.sdk.*` resource attributes, a warning for a missing `serviceName`, router adapters that are safe to attach twice, `mapleReactErrorHandler` passes errors on to `console.error`, `traced` accepts a synchronous function, and `captureException` before `init` is kept.

- ef33c0d: The browser client's uncaught-error capture no longer reports errors thrown by browser extensions (an extension's script, or a rejection whose top frame is one) or the benign `ResizeObserver loop` notices, as `@maple/browser` already does.
- 13abd6c: Foldkit: the `pageload` span records where the time went before the app started. `maple.pageload.response_start_ms` and `maple.pageload.response_end_ms` are the document's first and last byte. `maple.pageload.init_ms` is when `init` ran. All are ms since navigation start.

## 0.12.1

### Patch Changes

- bf01691: The Foldkit adapter no longer reports slow `update`, `view` or patch phases while the tab is hidden. A background tab is throttled by the browser, so those timings measured the throttling rather than the app.

## 0.12.0

### Minor Changes

- af2b366: Browser telemetry follows the OpenTelemetry conventions more closely. Rename these keys in saved queries, dashboards and alerts:

    - `app.navigation.interrupted` is now `maple.navigation.interrupted` (both SDKs). `app.*` belongs to the semantic conventions.
    - `browser.timezone` is now `maple.browser.timezone` (`@maple-dev/effect-sdk`). It is not a semantic-convention key.
    - An interrupted span (`@maple-dev/effect-sdk`) is still `Ok`, but carries `maple.interrupted: true` instead of a status message, `status.interrupted` and `span.label`. A status message is reserved for `Error`.

    `@maple-dev/effect-sdk` also sets `error.type` on every failed span that lacks one (`TransportError` for a request that never got a response, otherwise the error's name), and browser presets report `telemetry.sdk.name`, `telemetry.sdk.language` (`webjs`) and `telemetry.sdk.version`.

- 75a59ca: New `@maple-dev/effect-sdk/foldkit` entry point for Foldkit apps. `MapleFoldkit.make(config).instrument(appConfig)` wraps a `Runtime.makeApplication` config: Command spans are grouped under the page load or navigation that caused them, Commands that finished without a child span (focus, scroll, hover delays) are dropped, Command args export as `maple.foldkit.arg.<key>`, only ids and flags unless allowed by name, runtime crashes are reported with the recent Message tags, and slow `update`, `view` and DOM patch phases become spans.

### Patch Changes

- f34141f: Add `replay.canvasFps` to record `<canvas>` content, such as charts, in session replays. Off by default, and never with `maskAllText`.
- c463f5c: Report the package's own version in the SDK hint sent to ingest. The 0.11 releases still sent the previous version.
- 7216bb9: Browser: requests cut off by a page unload are exported as `Unset` with `maple.connection_lost`, including the spans that passed the error up, instead of `Error`.

## 0.11.0

### Minor Changes

- 832b7db: `Maple.layer` takes the same span options as `MapleFlush.make` and the Cloudflare `make`, and all three classify spans the same way. New on every preset: `dropSpanSubtrees` drops a span and everything under it, `dropSpan` drops a finished span by predicate, and `isAnticipatedError` is the predicate form of `anticipatedErrorIdentifiers`. A server span that answered 5xx stays an error even when its failure is anticipated. On `Maple.layer`, unmatched-route 404 spans are now dropped and server spans that rendered a 5xx are recorded as errors, which can surface new error groups.

## 0.10.2

### Patch Changes

- 737e082: Raw HTTP client spans no longer open error issues for failures the caller already handled. A 4xx client span keeps its `Error` status but no longer carries an `exception` event, so error tracking leaves the issue to the caller's span: one that does not handle the 4xx still fails and reports it. In the browser preset, a request that fails in transport while the page was hidden, unloading or offline exports as `Unset` with the reason in `maple.connection_lost`.

## 0.10.1

### Patch Changes

- ed8a412: A 5xx server span keeps its `HttpServerErrorResponse` exception on Effect 4.0.2 and later, which now fails the span itself with an `HttpServerError` for any 5xx response. Without this, those responses were grouped as one generic `HttpServerError` issue.
