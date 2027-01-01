# Maple Probes protocol, version 1

A probe records one approved value from a running service for a short time, without a deploy. This document is everything an SDK needs to implement, in any language. [`conformance/run.ts`](../conformance/run.ts) checks it.

An SDK does three things: it asks Maple whether a probe is active, it adds an event to the active OpenTelemetry span when one is, and it can report which probes the process has. Values leave only through the application's own OpenTelemetry exporter. They never go to the two endpoints below.

MUST, SHOULD and MAY have their RFC 2119 meanings.

## The API an SDK offers

One call at a fixed place in the code, named after the language's own conventions:

```text
probe("checkout.charge", { provider: provider, items: 3 })
```

- The first argument is the target ID: 1 to 128 characters matching `[a-zA-Z0-9_][a-zA-Z0-9_./:@-]*`. It is unique to one place in the code and never contains request data.
- The second maps parameter names to values. A name has 1 to 128 characters and matches `[A-Za-z_$][A-Za-z0-9_$]*`. Passing a value is the application's approval to capture it.
- The call MUST return nothing, MUST NOT throw and MUST NOT block. While no probe is active for its target, it SHOULD cost no more than a lookup.
- The first call registers the target with the names it passed. An SDK MAY also register targets earlier, for example from a declaration or a build step.
- A process holds at most 128 targets, 32 names per target and 256 names in total. Calls beyond that are ignored, with one warning.
- The SDK MUST drop [sensitive names](#sensitive-names) before registering. A target with no names left is ignored.

Without an API key the SDK stays off and sends nothing.

## Configuration

```http
GET /v2/probes/config?service=checkout&environment=production
Authorization: Bearer <key with probes:read>
```

`service` and `environment` MUST equal the `service.name` and `deployment.environment.name` on the application's spans, or Maple cannot find the capture. With no active probe the answer is:

```json
{ "service": "checkout", "environment": "production", "snapshot": { "revision": 4, "target": null } }
```

With one:

```json
{
	"service": "checkout",
	"environment": "production",
	"snapshot": {
		"revision": 5,
		"target": "checkout.charge",
		"parameter": "provider",
		"max_events": 10,
		"expires_at_ms": 1798550236990,
		"span_name": "POST /checkout"
	}
}
```

`span_name` is optional. Ignore fields you do not know.

### Transport

- Use HTTPS. Plain HTTP is allowed only to `localhost`, `127.0.0.1` and `[::1]`. Otherwise the SDK MUST NOT send the request.
- MUST NOT follow redirects, so the key never reaches another host.
- Give up after 2 seconds, and after 16 KB of decompressed body.
- Never log the key, a response body or an error text that could contain either.
- SHOULD NOT trace these requests as part of an application trace.

### Applying a response

| Response                                                                         | What the SDK does                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 401 or 403                                                                       | End the running capture. Keep checking.                |
| Any other failure: status, timeout, redirect, too large, not JSON, wrong shape   | Change nothing. The running capture keeps its expiry.  |
| `service` or `environment` differs from the request                              | Change nothing.                                        |
| `revision` lower than the last applied one                                       | Change nothing.                                        |
| `revision` equal to the last applied one                                         | Change nothing. The event budget does not start again. |
| Higher `revision`, `target` is null                                              | End the running capture.                               |
| Higher `revision`, `expires_at_ms` in the past                                   | End the running capture. Start nothing.                |
| Higher `revision`, target or parameter not registered, or `span_name` mismatched | End the running capture. Start nothing.                |
| Higher `revision`, everything matches                                            | End the running capture and start the new one.         |

If a revision named a target that was not registered, the SDK MUST accept the same revision again once that target registers.

`revision` is an integer from 0 to 2^53 - 1, `max_events` an integer from 1 to 100. Anything else is the wrong shape.

### How often

- **A process that keeps running** checks every 5 seconds in the background. The timer MUST NOT keep the process alive.
- **A runtime without background work** (Workers, Lambda) checks while it handles a request, at most every 30 seconds per process, and MUST NOT delay the response. Two requests MUST NOT wait for each other's check. A probe starts and stops later there, so its expiry matters more.

A key has 600 requests per minute, reports included. A large fleet needs a longer interval or several keys.

## Capture

When the application calls `probe` for the active target:

1. Stop if the capture has expired or its budget is used up. It expires at `expires_at_ms`, and at the latest 10 minutes after it started on a monotonic clock. Check on every call: a timer alone is not enough.
2. Read the one requested parameter. Accept only a boolean, a finite number or a string of up to 128 UTF-16 code units. MUST NOT convert, truncate or inspect anything else.
3. Find the active span. It must be recording, and its name must equal `span_name` if the configuration has one.
4. Apply the application's own value check, if it set one. An error in it counts as a refusal.
5. Take one from the budget of `max_events` per process, and add the event.

A call that stops before step 5 MUST NOT use up budget. No failure here may reach the application.

### The event

The event is named `maple.probe`.

| Attribute                 | Type                    | Value                                                                                 |
| ------------------------- | ----------------------- | ------------------------------------------------------------------------------------- |
| `maple.probe.target`      | string                  | The target ID                                                                         |
| `maple.probe.revision`    | integer                 | The revision that asked for it                                                        |
| `maple.probe.arg.<name>`  | boolean, number, string | The value, under the requested parameter name. Exactly one                            |
| `maple.probe.duration_ms` | number, optional        | How long the function took, if the SDK wraps a function. MUST be absent for `probe()` |

## Reports

Reports are optional. They let Maple list the available probes and say whether one reached a process.

```http
POST /v2/probe_reports
Authorization: Bearer <key with probe_reports~SERVICE~ENVIRONMENT:write>
Content-Type: application/json
```

```json
{
	"service": "checkout",
	"environment": "production",
	"instance": "2580ee4e-d011-4c62-9eb3-3c568c0de9f0",
	"revision": 5,
	"targets": [
		{
			"target": "checkout.charge",
			"parameters": ["provider"],
			"bound": true,
			"span_name": "POST /checkout"
		}
	]
}
```

- `instance` is a random UUID, created once per process.
- `revision` is the last one the SDK accepted. Do not report before the first valid configuration.
- `bound` says the code for this target is in place. For `probe()` it is always true.
- `span_name` is optional. Send it only if the target always runs in a span with this name. Maple needs it to suggest a probe in an investigation. Without it, people and agents can still start one by hand.
- MUST NOT contain a value, a file path or a refused name.
- Send one after a check when the content changed, and otherwise about once a minute. After a failure wait at least 15 seconds before sending the same content again.
- A failed report MUST NOT affect checking or capturing.

## Sensitive names

[`sensitive-names.json`](./sensitive-names.json) holds the shared lists. Refuse a name if any of these is true:

1. Lowercased and without `_` and `$`, it contains an entry of `contains`, or equals an entry of `words`.
2. One of its words equals an entry of `words`, or starts or ends with an entry of `wordAffixes`. Words are split at `_`, `$`, digits, between a lowercase and an uppercase letter, and before the last capital of an acronym (`OTPCode` is `OTP` and `Code`). Two of these can share a letter: `userAPin` is `user`, `A` and `Pin`.

`examples` in the same file are test cases. Maple's API applies the same rule when a probe is created. A name cannot prove that a value is safe, so this catches accidents and nothing more.

## Checking an SDK

Write a small program that uses the SDK and give its command to the runner:

```sh
node packages/probes/conformance/run.ts python3 conformance_app.py
```

The program reads its settings from `MAPLE_PROBE_API_URL`, `MAPLE_PROBE_SDK_KEY`, `MAPLE_PROBE_SERVICE`, `MAPLE_PROBE_ENVIRONMENT` and `MAPLE_PROBE_INTERVAL_MS`, starts the SDK with reports on, and keeps its spans in memory. It then answers each line on standard input with one line on standard output, and exits when standard input closes:

```text
> {"span": "POST /checkout", "target": "checkout.charge", "values": {"provider": "stripe"}}
< {"events": [{"name": "maple.probe", "attributes": {"maple.probe.target": "checkout.charge"}}]}
```

For each line it starts a span with that name, calls `probe` in it, ends the span and answers with the span's events. If `span` is missing, it calls `probe` without an active span and answers with an empty list. If `probe` throws, it answers `{"error": "..."}`. [`test/conformance-app.ts`](../test/conformance-app.ts) is the JavaScript one.

The runner cannot see everything. Test these in the SDK itself: the 10 minute limit, the target limits, non-finite numbers, the application's own value check, that no credential is logged, and the behaviour of a runtime without background work.
