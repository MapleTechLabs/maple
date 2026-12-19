# Maple Probes

Private pilot for Bun 1.4.5 and Node.js 24 ESM services using OpenTelemetry. The preload binds selected functions at startup. After that, an operator can briefly observe one approved argument on existing recording spans without restarting the service. Start with one staging process and synthetic traffic.

## Install the pilot

Maple supplies a private tarball. Install it in the service directory with your package manager.

```sh
# Bun
bun add ./maple-dev-probes-0.1.0-pilot.5.tgz

# Node.js
npm install ./maple-dev-probes-0.1.0-pilot.5.tgz
```

Use a machine with a supported native OXC parser build and keep optional dependencies enabled. The SDK ships compiled ESM. The examples below run TypeScript directly on Bun 1.4.5 or Node 24.14.1. A JavaScript service can use an ESM preload and the exact URL of its emitted JavaScript module instead. Keep target modules out of bundles that change function or parameter names.

## Test locally in the Maple repository

From the repository root with dependencies installed, run

```sh
bun run --cwd packages/probes demo:bun
bun run --cwd packages/probes demo
bun run --cwd packages/probes test
bun run --cwd packages/probes typecheck
bun run --cwd packages/probes test:packed
bun run --cwd packages/probes bench
```

The packed test installs the tarball and OpenTelemetry dependencies in isolated Bun and npm projects and runs the same loopback demo. Build a distribution with `cd packages/probes && npm pack`. The demo starts a controller and one checkout service. The controller waits for a report that the approved target is bound before enabling the probe. The service calls the same `charge(provider, orderId)` function three times. Look for an empty event list, a single `maple.probe` event on the second request's trace, then an empty list. The event includes the provider and duration in milliseconds. The order ID stays in the app.

## Connect to Maple

The API and AI services must share the database with the probe revisions and probe reports migrations applied. Each revision records a configuration change and the actor who made it. Reports hold the latest inventory per SDK process. Captured values travel through your existing OpenTelemetry exporter.

Use a server-side Maple API key with `probes:read` for the SDK. It can read probe settings across the organization. To enable discovery, select **Probe reports → Write** and enter the exact service and environment. Use a separate restricted key per deployment. For example, the API scope for checkout in staging is `probe_reports~checkout~staging:write`. Anyone with this credential can claim bindings for that deployment, so only install it in trusted processes. Set `reportTargets: true` as shown below. This requires the `probes:report` permission. The SDK never needs `probes:write`. Keep it separate from the application's ingest key and the agent's credential. Set `MAPLE_API_URL` to the regional Maple API origin and supply the key through your secret manager.

Load the registration module before the first import of any target. Choose the command for your runtime.

```sh
bun --preload ./register.ts ./server.ts
node --import ./register.ts ./server.ts
```

Bun uses a runtime plugin on exact local file paths. Use unbundled modules with plain file URLs and no other load plugin for the same path. Closing probes disables the transform and all active captures. Bun retains the file handler until process exit. Node uses synchronous module hooks. Both runtimes require a recording OpenTelemetry span and an active context manager.

Use a preload like this when the active OpenTelemetry span at the start of `charge` is named `payments.charge`.

```ts
import { installProbes, poll } from "@maple-dev/probes"

const probes = installProbes([
	{
		id: "checkout.charge",
		spanName: "payments.charge",
		module: new URL("./checkout.ts", import.meta.url),
		name: "charge",
		parameters: ["provider"],
	},
])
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

Call `closeProbes()` from the service shutdown handler. The poller requests `GET /v2/probes/config?service=checkout&environment=staging` every five seconds by default. It requires HTTPS except on loopback. A repeated revision returns `stale` and leaves the capture budget intact. Network failures cannot extend the local expiry deadline.

With a global OpenTelemetry tracer provider, each poll and report creates a separate client span under `maple-probes`. The span records the API hostname, HTTP method, fixed endpoint path and response status when available. It excludes query strings, credentials, payloads and exception text. The SDK suppresses automatic tracing of the underlying fetch. Set `traceRequests: false` on the source to disable these background spans without changing capture on application spans.

Discovery is off by default. When enabled, the poller sends a report to `POST /v2/probe_reports` when a revision or binding changes and approximately once a minute while polling succeeds. Each report includes a random instance ID, service, environment, observed revision, target IDs, optional span names, approved parameter names and binding flags. File paths and argument values stay out of reports. Use at most 128 targets with 32 parameters each and keep names within 128 characters. Report failures leave local probe operation intact.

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
5. For rollback, stop the active revision, confirm the SDK has seen the stop or wait for local expiry, remove the preload, restart the service and revoke its dedicated key. Revoking a key alone leaves any current capture running until local expiry. Stopping cannot delete already exported events. Apply the same retention and access controls as for your other traces.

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

- The loader rewrites only the selected ESM files in memory. It resolves symlinks at installation. Register targets before import, including after closing an earlier installation. Modules already loaded stay cached. It supports named function declarations with simple named parameters, including async functions. It skips generators, arrow functions, methods, function bodies with directives or direct nested function declarations, and missing parameters. It does not remap stack columns.
- The loader skips modules that reference `eval` because those calls can observe injected bindings. A TypeScript `this` declaration is never eligible for capture.
- Timing starts after parameter initialization and ends on body exit, including throws and time spent in explicit `await` expressions. A returned promise that the function does not await may finish later. The probe leaves promise identity and return semantics alone.
- Only a recording OpenTelemetry span active at entry can receive an event. Sampling, span limits, early span completion and downstream filtering still apply. The prototype does not install an exporter or integrate with the Effect SDK's own tracer.
- One active target per installation, one parameter per revision, up to 100 admissions per revision per process and at most ten minutes. Only booleans, finite numbers and strings of up to 128 UTF-16 code units are captured. A short string can still be sensitive. Only allow fields safe to export.
- The SDK filters common credential and personal data names such as `accessToken`, `api_key`, `password` and `customerEmail` from instrumentation and discovery. It skips a target if no parameters remain. This check cannot detect sensitive values under other names. Review each parameter before enabling it.
- Keep process clocks synchronized with the API. The SDK stops at the reported expiry or ten minutes after accepting the revision, whichever comes first. Polling the same revision cannot extend it.
- One configuration applies to every opted-in process in the organization with that service and environment. Each process enforces its own budget. A restart resets the process budget. There is no fleet-wide event cap. One matching event confirms delivery for that revision on at least one span.

## Benchmark

The benchmark loads the same source twice in one process, once before hook registration and once with hooks. It alternates measurement order and reports median nanoseconds per call over 21 measured rounds after four warmups. It checks both never-enabled and previously enabled hooks. The checkout workload serializes a receipt and calls the instrumented arithmetic function. These are CPU microbenchmarks and exclude startup, polling, export and end-to-end request latency.
