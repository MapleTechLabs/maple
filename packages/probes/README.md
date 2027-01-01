# Maple Probes

Record one approved value from a running service for a short time, without a deploy. You mark the places once. Later an operator or an agent starts a short capture, and the value appears on your existing OpenTelemetry spans. This is a private pilot: start with one staging service and synthetic traffic.

```ts
import { createProbes, probe } from "@maple-dev/probes/probe"

createProbes({
	apiKey: process.env.MAPLE_PROBE_SDK_KEY,
	service: "checkout",
	environment: "staging",
}).start()

function charge(provider: string, items: number) {
	probe("checkout.charge", { provider, items })
	// ...
}
```

`probe` is an ordinary function call, so it works in any bundler, framework and runtime with `fetch`: Node.js, Bun and Cloudflare Workers are tested. Until someone starts a capture it costs a lookup.

- **Pass only values that are safe to store in a trace and share with a model.** Passing a value is your approval. `allowValue` in `createProbes` adds a last check on each value.
- **Use a fixed ID for each place in the code,** never one built from request data. A process holds 128 IDs, 32 names each and 256 names in total. The names come from the first call.
- **A probe is listed after its code has run once.** Adding one needs a deploy. Starting and stopping a capture does not.
- **Call it inside a recording span.** Without one, nothing is recorded.
- An investigation cannot suggest these probes by itself yet. Start them over MCP, as in [Manual captures](#manual-captures-over-mcp).
- Booleans, finite numbers and strings of up to 128 characters are captured. Objects never are. Names like `accessToken` or `email` are refused, which catches accidents but cannot tell whether a value is sensitive.

Without an API key everything stays off. See [Connect to Maple](#connect-to-maple) for the key. `service` and `environment` must match your spans.

### Cloudflare Workers and other short-lived runtimes

There is no background work between requests, so check while handling one. `refresh` resolves at once when the last check is under 30 seconds old.

```ts
let probes: ReturnType<typeof createProbes> | undefined

export default {
	async fetch(request, env, context) {
		probes ??= createProbes({
			apiKey: env.MAPLE_PROBE_SDK_KEY,
			service: "checkout",
			environment: "production",
		})
		context.waitUntil(probes.refresh())
		return handle(request)
	},
}
```

Every isolate checks for itself. A key has 600 requests per minute, so with more than about 200 busy isolates raise `intervalMs` or set `reportTargets: false`.

### Effect

```ts
import { probe, probesLayer } from "@maple-dev/probes/probe-effect"
```

Provide `probesLayer({ apiKey, service, environment })` once at the root. `probe` then uses the current Effect span. Call it from inside the effect.

### Other languages

The API does not depend on JavaScript. [The protocol](https://github.com/MapleTechLabs/maple/blob/main/packages/probes/protocol/README.md) describes everything an SDK has to do, and the [conformance suite](https://github.com/MapleTechLabs/maple/blob/main/packages/probes/conformance/run.ts) checks one in any language. Python and Go are planned.

## Without changing the code

The rest of this guide covers hooks that wrap whole functions without a `probe` call, and also record how long they took. They are specific to JavaScript: a preload for unbundled Bun 1.4.5 and Node.js 24 ESM services, and a build plugin for Bun bundles.

## Install the pilot

Maple supplies a private tarball. Install it in the service directory with your package manager.

Upgrading to pilot.7 requires a synchronous `allowValue` callback for both OpenTelemetry and Effect. An older JavaScript preload without this callback keeps the application running with no probe targets. Update the preload and restart the service once. Return `true` only for known values that are safe to retain and share with the model.

```sh
# Bun
bun add ./maple-dev-probes-0.1.0-pilot.7.tgz

# Node.js
npm install ./maple-dev-probes-0.1.0-pilot.7.tgz
```

Use a machine with a supported native OXC parser build and keep optional dependencies enabled. The SDK ships compiled ESM. The examples below run TypeScript directly on Bun 1.4.5 or Node 24.14.1. A JavaScript service can use an ESM preload and the exact URL of its emitted JavaScript module instead. The preload cannot see inside a bundle. If you deploy one, compile the probes into it as described in [Bundled Effect services](#bundled-effect-services).

## Test locally in the Maple repository

From the repository root with dependencies installed, run

```sh
bun run --cwd packages/probes demo:bun
bun run --cwd packages/probes demo
bun run --cwd packages/probes test
bun run --cwd packages/probes typecheck
bun run --cwd packages/probes conformance
bun run --cwd packages/probes test:packed
bun run --cwd packages/probes bench
```

The packed test installs the tarball and OpenTelemetry dependencies in isolated Bun and npm projects and runs the same loopback demo. Build a distribution with `cd packages/probes && npm pack`. The demo starts a controller and one checkout service. The controller waits for a report that the approved target is bound before enabling the probe. The service calls the same `charge(provider, orderId)` function three times. Look for an empty event list, a single `maple.probe` event on the second request's trace, then an empty list. The event includes the provider and duration in milliseconds. The order ID stays in the app.

## Dynamic probes for Effect

The private pilot can capture one approved argument from a named `Effect.fn` on Bun 1.4.5 or Node.js 24 with Effect 4.2.1. You choose the modules and the capture policy once. Later, an operator can request a brief sample through MCP or approve a suggestion in an investigation. The event goes on the function's existing Effect span.

For example, suppose a slow checkout has a `Pricing.quote` span. You want to check whether the slow requests use the same plan. Leave the business function unchanged.

```ts
// pricing.ts
import { Effect } from "effect"

export const quote = Effect.fn("Pricing.quote")(function* (plan: string, orderId: string) {
	return yield* lookupPrice(plan, orderId)
})
```

Install the private tarball supplied by Maple alongside `@maple-dev/effect-sdk` and `effect`. Start in staging with synthetic requests. The following preload discovers named functions in the selected file. It allows only the `plan` parameter on pricing operations and drops any value outside the two known plans.

```ts
// register.ts
import { installEffectProbes } from "@maple-dev/probes/effect"

export const probes = installEffectProbes({
	modules: [new URL("./pricing.ts", import.meta.url)],
	allow: ({ spanName, parameter }) => spanName.startsWith("Pricing.") && parameter === "plan",
	allowValue: ({ value }) => value === "free" || value === "pro",
})
```

Merge the polling layer into your long-running application once. Use a separate server-side API key with `probes:read` and `probe_reports~checkout~staging:write`. Keep your ingest key in `MAPLE_INGEST_KEY`. The two layers must use the same service and environment.

```ts
// server.ts
import { Maple } from "@maple-dev/effect-sdk/server"
import { Effect, Layer } from "effect"
import { probes } from "./register.ts"
import { server } from "./app.ts"

const service = "checkout"
const environment = "staging"
const telemetry = Layer.merge(
	Maple.layer({ serviceName: service, environment }),
	probes.layer({
		service,
		environment,
		apiUrl: process.env.MAPLE_API_URL ?? "",
		apiKey: process.env.MAPLE_PROBE_SDK_KEY ?? "",
		reportTargets: true,
	}),
)

await Effect.runPromise(server.pipe(Effect.provide(telemetry)))
```

Set `MAPLE_API_URL` to your regional Maple API origin and preload the registration before any application imports.

```sh
bun --preload ./register.ts ./server.ts
# or
node --import ./register.ts ./server.ts
```

In an authorized MCP client, try this request.

> List probe targets for checkout in staging. If Pricing.quote is bound and no capture is running, ask me before capturing plan for 60 seconds with a maximum of five events per process. Verify delivery, inspect the stored span, and stop that revision even if verification fails.

Run a few synthetic checkouts after approval. Look for `maple.probe.arg.plan` on a `maple.probe` event. A matching plan is evidence about the sampled calls. It cannot establish why a checkout was slow.

The pilot scans unbundled ESM files for unique literal operation names and simple named parameters. It skips destructuring, defaults, dynamic names and modules that reference `eval`. Review the selected files before adding new operations. The same policy applies to future matching functions. Only enable values that are safe to store in traces and share with the model.

A saved Effect checks for an active probe each time it runs. The SDK follows the fiber through asynchronous work, failure and interruption. Sampling still applies. Closing the application scope stops polling and disarms the probes. Existing telemetry stays subject to your normal retention policy.

The `/effect` entry point is optional. Regular OpenTelemetry users do not need to install Effect. The loader recognizes `import { Effect } from "effect"` (including aliases) and `import * as Effect from "effect/Effect"`. Use unique span names that fit the probe target ID format across your selected files. Duplicate names reject registration. For a service directory, you can build the list locally with `globSync` from `node:fs`.

```ts
const modules = globSync("src/pricing/**/*.ts").map((file) => pathToFileURL(file))
```

Use `pathToFileURL` from `node:url` and run from the project root. Keep the list narrow. The SDK reads these files at registration, then checks the argument positions again when each module loads. It binds up to 128 targets with 32 approved parameters each. `allow` must return `true` for each eligible parameter. The required synchronous `allowValue` receives only the selected scalar, target ID and parameter name. A rejection or exception skips the event without consuming the budget.

## Bundled Effect services

A bundle no longer contains the files a preload would rewrite, so add the hooks while `Bun.build` runs. Minified bundles work, because the hooks are added before names change. The bundle can run on Bun or Node.js.

```ts
// build.ts
import { effectProbes } from "@maple-dev/probes/bun"

await Bun.build({
	entrypoints: ["./server.ts"],
	outdir: "dist",
	target: "bun",
	plugins: [
		effectProbes({
			modules: [new URL("./pricing.ts", import.meta.url)],
			allow: ({ spanName, parameter }) => spanName.startsWith("Pricing.") && parameter === "plan",
		}),
	],
})
```

In the application, replace `register.ts` with the bundled runtime and provide `probes.layer` with the same source options as above. There is no preload.

```ts
import { bundledEffectProbes } from "@maple-dev/probes/bundled"

export const probes = bundledEffectProbes({
	allowValue: ({ value }) => value === "free" || value === "pro",
})
```

The build fixes which functions and parameters can be captured. It fails if the selection matches nothing or a selected module is not part of the bundle. Changing them needs a new build. Starting and stopping a capture does not. The runtime contains no parser. Bundle `@maple-dev/probes` with the application instead of marking it external, or the hooks and the runtime use two copies. Create one runtime per process. If no target has loaded at startup, it logs a warning.

To run the same code from source, pass the plugin to `Bun.plugin` in a preload. `bun --watch` does not follow files a plugin loads, so only do this when you need probes. For other bundlers and Cloudflare Workers, use `probe`.

## Connect to Maple

The API and AI services must share the database with the probe revisions and probe reports migrations applied. Each revision records a configuration change and the actor who made it. Reports hold the latest inventory per SDK process. Captured values travel through your existing OpenTelemetry exporter.

Use a server-side Maple API key with `probes:read` for the SDK. It can read probe settings across the organization. To enable discovery, select **Probe reports → Write** and enter the exact service and environment. Use a separate restricted key per deployment. For example, the API scope for checkout in staging is `probe_reports~checkout~staging:write`. Anyone with this credential can claim bindings for that deployment, so only install it in trusted processes. Set `reportTargets: true` as shown below. This requires the `probes:report` permission. The SDK never needs `probes:write`. Keep it separate from the application's ingest key and the agent's credential. Set `MAPLE_API_URL` to the regional Maple API origin and supply the key through your secret manager.

Load the registration module before the first import of any target. Choose the command for your runtime.

```sh
bun --preload ./register.ts ./server.ts
node --import ./register.ts ./server.ts
```

Bun uses a runtime plugin on exact local file paths. Use unbundled modules with plain file URLs and no other load plugin for the same path. Closing probes disables the transform and all active captures. Bun retains the file handler until process exit. Node uses synchronous module hooks. The plain OpenTelemetry entry point requires a recording span and an active context manager on both runtimes.

Use a preload like this when the active OpenTelemetry span at the start of `charge` is named `payments.charge`.

```ts
import { installProbes, poll } from "@maple-dev/probes"

const probes = installProbes(
	[
		{
			id: "checkout.charge",
			spanName: "payments.charge",
			module: new URL("./checkout.ts", import.meta.url),
			name: "charge",
			parameters: ["provider"],
		},
	],
	{ allowValue: ({ value }) => value === "stripe" || value === "adyen" },
)
const source = {
	apiUrl: process.env.MAPLE_API_URL ?? "",
	apiKey: process.env.MAPLE_PROBE_SDK_KEY ?? "",
	service: "checkout",
	environment: "staging",
	reportTargets: true,
}
const shutdown = new AbortController()

async function watch() {
	for await (const status of poll(probes, source, shutdown.signal)) {
		if (status.startsWith("report-")) console.warn("Maple probe discovery", status)
		else if (status !== "stale") console.info("Maple probe", status)
	}
}

void watch().catch(() => console.warn("Probe polling stopped"))

export function closeProbes() {
	shutdown.abort()
	probes.close()
}
```

Call `closeProbes()` from the service shutdown handler. The poller requests `GET /v2/probes/config?service=checkout&environment=staging` every five seconds by default. It requires HTTPS except on loopback. A repeated revision returns `stale` and leaves the capture budget intact. Network failures cannot extend the local expiry deadline. A 401 or 403 ends the running capture. A configuration above 16 KB is refused.

With a global OpenTelemetry tracer provider, each poll and report creates a separate client span under `maple-probes`. The span records the API hostname, HTTP method, fixed endpoint path and response status when available. It excludes query strings, credentials, payloads and exception text. The SDK suppresses automatic tracing of the underlying fetch. Set `traceRequests: false` on the source to disable these background spans without changing capture on application spans.

Discovery is off by default. When enabled, the poller sends a report to `POST /v2/probe_reports` when a revision or binding changes and approximately once a minute while polling succeeds. Each report includes a random instance ID, service, environment, observed revision, target IDs, optional span names, approved parameter names and binding flags. File paths and argument values stay out of reports. Use at most 128 targets with 32 parameters each, no more than 256 target and parameter pairs per process, and keep names within 128 characters. Installation throws above these limits, and the API refuses a larger report. Report failures leave local probe operation intact.

Configuration polls and reports share the v2 API limit of 600 requests per minute per key. At the default interval, each process makes about 12 polls per minute plus reports. Leave room for startups and configuration changes. For larger fleets, increase the poll interval or use separate deployment-scoped keys for groups of processes. Longer intervals delay activation and early stops.

A deployment key authenticates a report for its service and environment. The SDK supplies the instance ID and binding status. Anyone with the same key can report another instance or change its reported state. Treat counts as guidance. Confirm delivery in stored spans and keep reporting credentials limited to trusted processes.

If discovery fails, `poll` yields the local configuration result first, then a separate diagnostic for the failed POST. For `report-forbidden` (401 or 403), check the SDK key and its deployment-specific reporting scope. For `report-rejected`, check the API response status in server logs. For `report-offline`, check connectivity and timeouts. An unchanged manifest is retried on the next poll after 15 seconds.

## Investigations in Maple

When existing telemetry leaves a question unanswered, an investigation can include a single probe suggestion with its diagnosis. Set `spanName` to opt a target into AI suggestions. The SDK checks the active span name at entry for every capture on that target. The span implementation must expose its name. Omit this setting to keep a target manual-only. Use stable operation names without customer data.

Maple checks for a recent bound target, consistent span mappings, an idle scope and trace evidence from the past 24 hours. An ambiguous root or repeated target span, conflicting mappings or a truncated inventory prevent a suggestion. The affected request and the target must both record an error for an error investigation. A latency comparison needs two non-error requests on opposite sides of a threshold. The change in target duration must account for at least half the request slowdown. These are pilot heuristics. The check cannot establish causation or judge whether every question is worth asking.

The card identifies the missing observation and proposed next actions. Open the linked traces and decide whether the result could change the response to the incident. A proposal alone captures nothing. Approval in the investigation thread requires `ai:act`, `ai:ask`, `investigations:run`, `probes:manage`, `probes:read` and unrestricted `telemetry:read`. Probe collection cannot be limited to individual namespaces. Maple repeats the evidence and binding checks at approval time and rechecks access when the follow-up starts or resumes.

Approval authorizes up to five events per process over 60 seconds. The thread checks for a matching stored event immediately and again at five and ten seconds. It then checks every ten seconds, with a final check ten seconds after expiry. Each check verifies current access. If a service is temporarily unavailable, Maple retries up to twice within that window. Revoked access ends verification immediately. It requests a stop for that revision once the requested event or pair arrives, on cancellation during polling, on verification failure or if the model credit check refuses the turn. If publication returns an error, Maple looks up the approval ID before closing the proposal. If that lookup fails or the worker exits before recording the result, retry the same approval. An existing revision is reused even after expiry. After a chat restart, the session can resume verification without publishing another capture. The local expiry remains in force if the service loses contact.

An optional `comparison` on an investigation proposal or `verify_probe` changes the evidence requirement. The SDK still captures one approved argument with the same budget. Maple matches two distinct traces of the same root operation in the approved service and environment.

- `{"kind":"error"}` compares an Error root with an Ok or Unset root. Unset means no recorded error.
- `{"kind":"latency","threshold_ms":40}` compares non-error roots below 40 ms with those at or above 40 ms. Choose a positive integer threshold between observed request durations, up to 900,000 ms.

ClickHouse selects up to two spans after checking the matching traces for both outcomes. A comparison requires exactly one matching event across the entire trace. Maple excludes retries on the same span or on sibling spans, and traces with competing roots. Both trace roots must be available in the service and time window. A downstream service whose root is elsewhere cannot provide this comparison. The pair is chosen by outcome, independently of the values. ClickHouse compares stored string representations. `pair.argument_equal` reports equality without returning the argument. Each side contains a trace ID, probe span ID and root timing and status. A single delivered event without a pair is insufficient. The investigation reports `comparison_incomplete` if it receives only one side before the deadline. The event limit can be exhausted by one outcome alone.

The follow-up can read the original investigation, the traces and the spans. It posts an assessment in the same conversation and leaves the filed diagnosis intact. Approve only values that are safe to store in telemetry and share with the model. A live sample reflects current traffic and may differ from the original incident.

## First staging trial

1. Confirm the API, AI, web and database changes are deployed together in staging. Send one synthetic request and confirm the expected root and child span are stored under the configured service and environment.
2. Check `list_probe_targets` for the expected operation and a positive bound count. Verify `get_probe` shows an idle service. Send a fast and a slow request with different synthetic providers. Keep this low-rate traffic alternating during the trial.
3. Start an investigation with the slow trace ID. Check both citations, the proposed argument, the two next actions and the per-process limit. First deny a proposal and confirm the revision remains idle. Repeat and approve only if the observation is useful.
4. Inspect the returned traces for a matching revision and the single allowed argument. Confirm Maple stops the revision or reports expiry. After the SDK's next poll, send another request and check it has no new probe event. Exercise a separate failing step with no mapped target and verify there is no request to capture a healthy sibling.
5. For rollback, stop the active revision, confirm the SDK has seen the stop or wait for local expiry, remove the preload, restart the service and revoke its dedicated key. Revoking a key also ends a running capture at the SDK's next poll, unless Maple is unreachable. Stopping cannot delete already exported events. Apply the same retention and access controls as for your other traces.

## Manual captures over MCP

Use a Maple admin or a custom role with `probes:manage`. With a scoped MCP key, `create_probe` and `stop_probe` require `probes:write` and write access to every baseline MCP family listed below. A key with only read access to any baseline family stays read-only across MCP, even with `probes:write`. Reading requires the `probes:read` permission and matching scope, both included in their respective write grants. Maple chat offers only the checked investigation path to start captures. The direct MCP creation tool is for manual operation and skips investigation evidence checks. Clients must handle user confirmation and cleanup themselves.

The baseline MCP families are `traces`, `logs`, `metrics`, `services`, `service_map`, `error_issues`, `session_replays`, `alerts`, `anomalies`, `dashboards`, `sources`, `instrumentation` and `integrations`. Only grant these permissions to a trusted operator. Keep the SDK on its separate restricted key.

1. Call `list_probe_targets` with `service` and `environment`. Choose a target and parameter pair with at least one bound process. Counts cover reports from the last three minutes, capped at 100 processes and 200 pairs. Check `truncated` before interpreting counts. If reporting is disabled, consult the application preload. Call `get_probe` with the same scope to check for an existing capture.
2. With the user's approval, call `create_probe` with the following arguments.

```json
{
	"service": "checkout",
	"environment": "staging",
	"target": "checkout.charge",
	"parameter": "provider",
	"duration_seconds": 120,
	"max_events": 10
}
```

3. Wait for the next poll and exercise the code path. Call `verify_probe` with `service`, `environment` and the activation's `revision`. This requires `telemetry:read` and, for scoped keys, `traces:read` in addition to probe read access. Only `delivered` confirms storage. Follow the returned trace and span IDs to inspect the capture.
4. Call `stop_probe` with the same service, environment and the activation's `revision` to end it early. Processes stop on their next successful poll or at local expiry, whichever comes first. Stopping cancels in-flight captures. A conflicting creation or a stop for an old revision is rejected.

### Reading verification results

| Status                   | Meaning                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `awaiting_sdk`           | No fresh process report for this revision. Reporting may be disabled.                                                             |
| `unbound`                | A process observed the revision, but none reported this exact target and parameter bound. Check the allowlist and module loading. |
| `waiting_for_event`      | At least one process bound the pair. Check traffic, recording spans and exporter delay.                                           |
| `ended_without_evidence` | The capture ended with no matching event found yet. Retry after export.                                                           |
| `delivered`              | A stored span contains a matching event. This works even without SDK reporting.                                                   |

Verification checks one event for the target, revision, duration and argument key from activation up to the original expiry. An early stop takes effect on each process at its next successful poll. Verification still accepts events recorded before that poll and exported later. Investigation evidence also requires exactly one in-scope trace root matching the approved request operation. It checks the span's `service.name` and `deployment.environment.name` (or legacy `deployment.environment`) against the polling scope. Keep service clocks synchronized. To bound reads, verification skips spans that began more than 15 minutes before activation. Late exports remain verifiable while the span is retained.

## Boundaries

- The loader rewrites only the selected ESM files in memory. The build plugin follows the same selection rules. It resolves symlinks at installation. Register targets before import, including after closing an earlier installation. Modules already loaded stay cached. The plain OpenTelemetry entry point supports named function declarations with simple named parameters, including async functions. It skips generators, arrow functions, methods, function bodies with directives or direct nested function declarations, and missing parameters. It does not remap stack columns.
- The loader skips modules that reference `eval` because those calls can observe injected bindings. A TypeScript `this` declaration is never eligible for capture.
- Timing starts after parameter initialization and ends on body exit, including throws and time spent in explicit `await` expressions. A returned promise that the function does not await may finish later. The probe leaves promise identity and return semantics alone.
- The plain OpenTelemetry entry point requires a recording span active at function entry. Sampling, span limits, early span completion and downstream filtering still apply. Use the dedicated `/effect` entry point for the Effect SDK's fiber-local tracer.
- One active target per installation, one parameter per revision, up to 100 admissions per revision per process and at most ten minutes. Only booleans, finite numbers and strings of up to 128 UTF-16 code units are captured. A short string can still be sensitive. Only allow fields safe to export.
- The SDK filters common credential and personal data names such as `accessToken`, `api_key`, `ingestKey`, `otp`, `password` and `customerEmail` from instrumentation and discovery. It skips a target if no parameters remain. This check cannot detect sensitive values under other names. Review each parameter before enabling it.
- Keep process clocks synchronized with the API. The SDK stops at the reported expiry or ten minutes after accepting the revision, whichever comes first. Polling the same revision cannot extend it.
- One configuration applies to every opted-in process in the organization with that service and environment. Each process enforces its own budget. A restart resets the process budget. There is no fleet-wide event cap. One matching event confirms delivery for that revision on at least one span.

## Benchmark

The benchmark loads the same source twice in one process, once before hook registration and once with hooks. It alternates measurement order and reports median nanoseconds per call over 21 measured rounds after four warmups. It checks both never-enabled and previously enabled hooks. The checkout workload serializes a receipt and calls the instrumented arithmetic function. These are CPU microbenchmarks and exclude startup, polling, export and end-to-end request latency.
