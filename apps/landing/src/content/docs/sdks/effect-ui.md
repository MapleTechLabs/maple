---
title: "Effect SDK for Effect UI"
description: "Instrument Effect UI apps with OpenTelemetry: navigation traces, Command and query interaction stories, scrubbed args, failure reports, and slow-phase spans."
group: "Instrumentation"
order: 4.05
navLabel: "Effect UI"
sdk: "effect"
---

The `/effect-ui` entry point of `@maple-dev/effect-sdk` instruments an Effect UI (`effect/ui`) app. [Install the SDK](/docs/sdks/effect#install) first with `effect` 4.2.0 or later.

Effect UI runs every `Command` and `Query` fetch in its own Effect span and logs runtime transitions to `MessageLog`. On their own, those spans export as disconnected root traces with raw internal attributes. `MapleEffectUi` groups them under page loads and navigations, attaches what triggered each Command and how it ended, drops UI-only Commands that did no traced work, and records failed instances and slow render phases.

## Quick start

Create the telemetry once, provide `maple.layer` when mounting your root component, and call `maple.navigated(pathname)` whenever the route changes:

```typescript
import { MapleEffectUi } from "@maple-dev/effect-sdk/effect-ui"
import { BrowserHost } from "effect/ui/html"
import { Effect, Layer } from "effect"

const maple = MapleEffectUi.make({
	serviceName: "acme-web",
	ingestKey: "maple_pk_...",
	// region: "eu", // uncomment for EU organizations
	routeName: (pathname) => routeTagFor(pathname),
	webVitals: true,
	// Optional: tighten View and Flush to 16ms (one 60Hz frame)
	slowPhases: { View: 16, Flush: 16 },
})

Effect.runFork(
	Layer.launch(BrowserHost.mount(App, {}, root).pipe(Layer.provide(maple.layer))),
)

// Call inside your router's route-change callback (link click, Back, Forward),
// not on initial mount: `MapleEffectUi.make` already opens the initial `pageload` span.
const onRouteChange = (pathname: string) => {
	maple.navigated(pathname)
}
```

`MapleEffectUi.make` builds on [`MapleFlush.make`](/docs/sdks/effect-client#mapleflushmake), so flush on unload, sessions, session replay, privacy, web vitals and global error capture all work the same way as the browser entry point. It accepts every `MapleFlush.make` option.

If you already manage your own tracer (for example in a lab, harness or custom client setup), use `MapleEffectUi.observe({ captureException })` to compose Effect UI observation onto the `Tracer` and `MessageLog` already in context. It fans out with any existing `MessageLog`, so DevTools and test hosts keep working.

## What it records

### Page loads and navigations

When `routeName` is provided, `MapleEffectUi.make` opens a `pageload <route>` span starting at the browser's navigation start (`performance` navigation timing), carrying `url.path` plus boot timings (`maple.pageload.response_start_ms`, `maple.pageload.response_end_ms`, `maple.pageload.init_ms`). Each `maple.navigated(pathname)` call closes the previous navigation at its last child's end and opens a `navigate <route>` span.

Every parentless Command, Query and slow-phase span that starts while a navigation is open becomes a child of that navigation. Outgoing `HttpClient` calls nest inside those spans and send `traceparent`, so one trace runs from the browser click to your backend and database.

A navigation closes:

- 150ms after its last child finishes, if no new child starts in the meantime.
- 1 second after it started, if no child started at all.
- After 30 seconds at the latest (`maple.navigation.interrupted: true`).

A `Query.StreamService` runs its entire lifetime in a single span. Once a declared stream query delivers its first value (`QueryChanged`), the SDK releases it from the open navigation so long-lived streams do not pin navigation durations to the 30-second cap. The stream query's own span keeps running and still exports when the stream closes.

### Commands and interaction stories

A Command that finishes cleanly without starting a child span (focus moves, scrolls, debounce timers) is treated as UI-only work and dropped. Commands that run an HTTP request, RPC or traced Effect export, and failed Commands always export. List a Command name in `keepCommands` (for example `["LoadClerk"]`) to export it even when it starts no child span.

Exported Command spans record the full interaction story that Maple's trace view renders in the waterfall and span panel:

| Attribute                               | Meaning                                                                             |
| --------------------------------------- | ----------------------------------------------------------------------------------- |
| `maple.effect_ui.source` / `source_name` | What triggered the issuing message (`DomEvent` + `click`, `Mount`, `Query`, ...)    |
| `maple.effect_ui.message`               | Tag of the Message whose `update` issued the Command, or `init` on mount            |
| `maple.effect_ui.path`                  | Component path with instance keys stripped (`/OrdersPage/OrderForm`, never `[42]`)  |
| `maple.effect_ui.command.mode`          | Concurrency mode (`switch`, `exhaust`, `concurrent`, ...)                           |
| `maple.effect_ui.command.outcome`       | `Completed`, `Interrupted` or `Failed`                                              |
| `maple.effect_ui.command.interrupt_reason` | Why an interrupted Command stopped (`switch`, `unmount`, `layer`, `self`)        |
| `maple.effect_ui.command.wait`          | How a refetch wait ended (`settled`, `nothing`, `budget`, `switch`, `interrupt`)    |
| `maple.effect_ui.command.outstanding`   | Query names still pending when a refetch wait hit its budget                        |
| `maple.effect_ui.command.result`        | Tag of the last Message the Command sent back                                       |

Messages sent by a Command are recorded as span events on that Command (up to 50 per span); messages outside a Command attach to the open navigation span. Only message tags, source kinds and component names are recorded, never message payloads, models or props.

### Queries

Query fetch spans carry `maple.effect_ui.query.trigger` (`watch`, `get`, `prefetch`, `visibility`, `connectivity`, `interval`, `invalidation`, `loadMore`, `reset`), `maple.effect_ui.query.restart` and, for paginated queries, `maple.effect_ui.query.page`.

### Scrubbed Command args

Command args export as `maple.effect_ui.arg.<key>` under a default-deny policy so user text, tokens and payloads do not leak into traces:

| `commandArgs`             | Exports                                                                     |
| ------------------------- | --------------------------------------------------------------------------- |
| `"ids"` (default)         | Keys named `id` or ending in `Id`, `Ids`, `_id`, `_ids`; booleans and nulls |
| `{ allow: ["provider"] }` | The `"ids"` set plus the named keys                                         |
| `"all"`                   | Every arg                                                                   |
| `"none"`                  | No args                                                                     |

Redacted keys still appear with the value `[redacted]`, so you can see which args a Command received. Strings are capped at 256 characters and arrays at 20 items. Objects and arrays of objects are omitted.

### Slow phases

Any `update`, `view` or render `flush` that exceeds its budget exports as an `effect_ui.update`, `effect_ui.view` or `effect_ui.flush` span under the open navigation. Each carries `maple.effect_ui.phase`, `maple.effect_ui.duration_ms` and `maple.effect_ui.threshold_ms`; `update` and `view` also carry `maple.effect_ui.component` and scrubbed `maple.effect_ui.path`, and `update` carries `maple.effect_ui.message`.

Slow-phase spans are skipped while `document.visibilityState === "hidden"`, because browsers throttle background tabs.

Default budgets are `{ Update: 16, View: 50, Flush: 50 }` (in milliseconds). Lower `View` and `Flush` to `16` to catch every dropped 60Hz frame, or pass `slowPhases: false` to disable them.

### Failures

Unhandled failures logged to `MessageLog` (excluding clean interrupts from unmounts or `switch` mode) are reported as `effect_ui.failure` exceptions and flushed right away. Each report includes:

| Attribute                         | Value                                                      |
| --------------------------------- | ---------------------------------------------------------- |
| `maple.exception.source`          | `effect_ui.failure`                                        |
| `maple.effect_ui.failed_in`       | Runtime phase where the failure occurred                   |
| `maple.effect_ui.component`       | Component definition name                                  |
| `maple.effect_ui.path`            | Scrubbed component path                                    |
| `maple.effect_ui.failed_name`     | Command, query or subscription name, when present          |
| `maple.effect_ui.message`         | Tag of the Message being handled, when present             |
| `maple.effect_ui.recent_messages` | The last 20 Message tags, oldest first                     |

### Web vitals

With `webVitals: true`, LCP, CLS, INP, FCP and TTFB are reported as `browser.web_vital` log events linked to the `pageload` span once the app starts it.

## Name navigations by route

Always map URLs to a bounded route tag in `routeName`, never the raw path:

```typescript
const routeName = (pathname: string): string => {
	if (pathname === "/") return "Home"
	if (pathname.startsWith("/orders/")) return "OrderDetail"
	if (pathname.startsWith("/orders")) return "OrdersList"
	return "NotFound"
}
```

The scrubbed path stays on `url.path` for individual trace lookup, while the bounded span name (`pageload OrderDetail`, `navigate OrdersList`) lets percentiles, slow-route tables and alerts group cleanly.

## Configuration

`MapleEffectUi.make()` accepts every [`MapleFlush.make` option](/docs/sdks/effect-client#mapleflushmake) plus:

| Option         | Type                                     | Default                                | Description                                                                    |
| -------------- | ---------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------ |
| `routeName`    | `(pathname: string) => string`           | `undefined`                            | Route label for `pageload <route>` and `navigate <route>` spans                |
| `commandArgs`  | `"ids" \| "all" \| "none" \| { allow }`  | `"ids"`                                | Which Command args export. See [Scrubbed Command args](#scrubbed-command-args) |
| `keepCommands` | `ReadonlyArray<string>`                  | `[]`                                   | Commands exported even without starting a child span                           |
| `slowPhases`   | `false \| { Update?, View?, Flush? }`    | `{ Update: 16, View: 50, Flush: 50 }`  | Slow-phase budgets in ms, or `false` to disable                                |

## Verify

1. Load a route and click through to another page that triggers a `Command` or `Query`.
2. Open **Explore → Traces** in Maple and filter by your `serviceName`.
3. Confirm you see `pageload <route>` and `navigate <route>` traces with your queries and Commands nested underneath, and click a Command span to inspect its interaction flow (`trigger → message → Command → result`) and message timeline.

## Troubleshooting

- **No `pageload` or `navigate` spans appear.** Pass `routeName` to `MapleEffectUi.make()`, and call `maple.navigated(pathname)` on client route changes.
- **A boot Command is missing.** If it finishes without starting a child span, it is dropped as UI-only work. Add its name to `keepCommands`.
- **An arg shows `[redacted]`.** Its key does not match the `"ids"` policy. Add it to `commandArgs: { allow: [...] }` once you are sure it holds no user data.
- **Navigations stay open for 30 seconds.** A long-lived stream opened via `.get` inside a Command (rather than a declared `Query.StreamService`) or a keyed `queryMany` stream holds its navigation open until it ends.

## Next steps

- [Effect SDK in the browser](/docs/sdks/effect-client)
- [Explore traces](/docs/explore/traces)
- [Session replays](/docs/session-replay/replays)
- [OpenTelemetry conventions](/docs/concepts/otel-conventions)
