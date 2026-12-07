---
title: "Redaction and privacy"
description: "Redact sensitive telemetry in your app before export using Maple's value markers, maple.redacted.keys, and url.template so traces stay readable."
group: "Ingestion"
order: 2
---

Some telemetry should never leave the process that made it: a user's file paths, a search query, an email address, a page's URL. You can hide those in two places:

- **In your app, before export.** Nothing sensitive ever reaches Maple. This page covers how to do that so Maple can still tell you what was hidden.
- **At Maple's gateway, with [ingest rules](/docs/ingestion/ingest-rules#redact-rules).** Use these for data you can't change at the source.

Maple shows a value hidden with a marker as a **Redacted** chip, and an attribute listed in `maple.redacted.keys` as **Removed before sending**. A hidden value then never looks like a real one, and a missing attribute never looks like one your SDK forgot. An attribute deleted without being listed leaves nothing to show, so when you remove one, list it.

## Hide a value: use a marker

Replace the value, or the part of it you hide, with one of these markers:

| Marker              | Meaning                                                | Who writes it                                                    |
| ------------------- | ------------------------------------------------------ | ---------------------------------------------------------------- |
| `[REDACTED]`        | A hidden value.                                        | Maple's ingest rules (**Mask**), your own code.                  |
| `[REDACTED:<kind>]` | A hidden value of a known kind: `email`, `jwt`, `ipv4` | Maple's ingest rule detectors, your own code.                    |
| `REDACTED`          | A hidden value (capitals only).                        | OpenTelemetry's convention for URL credentials and query values. |
| `<redacted>`        | A hidden value.                                        | [Effect's `Redacted`](/docs/sdks/effect) values.                 |

A marker can stand for a whole value or a part of one. Hide only what is private and keep the rest:

```text
url.full    https://api.github.com/[REDACTED]?q=[REDACTED]
user.email  [REDACTED:email]
```

Maple shows the host of that URL, and puts a chip where the path and the query were. Percent-encoded markers (`%5BREDACTED%5D`) count too, since URL libraries often encode the brackets. Hide one segment of a path and the span keeps the rest of it as its label, such as `api.github.com/users/{redacted}/repos`.

Prefer a marker to deleting the attribute: the reader sees the value existed, and queries on the attribute still match it.

## Remove an attribute: list it in `maple.redacted.keys`

When you drop an attribute entirely, add its key to the span's or log's `maple.redacted.keys` attribute. Send it as a string array, or as one comma-separated string:

```text
maple.redacted.keys  ["url.path", "url.query", "server.address"]
```

Maple shows each listed key as a row whose value reads **Removed before sending** (with tooltip *"Removed before Maple stored it; only its key was kept"*), and hides `maple.redacted.keys` itself. Only key names go in it, never values. (Gateway **Remove** [ingest rules](/docs/ingestion/ingest-rules#redact-rules) also write their matched key pattern to `maple.redacted.keys` so removed attributes display the same indicator.)

## Keep span names useful: send `url.template`

An HTTP client span usually takes its name from the request's path. Hide the path and every request to a host reads as a bare `GET`. Send the route as a template instead, with the private parts as placeholders. This is OpenTelemetry's [`url.template`](https://opentelemetry.io/docs/specs/semconv/registry/attributes/url/#url-template) attribute:

```text
url.template  /repos/{owner}/{repo}/issues
```

Maple names the span by it, such as `GET api.github.com/repos/{owner}/{repo}/issues`. Without a template, the span panel's header shows the host and a **path redacted** note. Server spans have `http.route` for the same purpose, and most server frameworks set it already.

## Example: a scrubbing exporter

Scrub at the last step before export, so every span, log, and error message goes through it. This TypeScript example walks an OTLP JSON payload: it drops some attributes and records them, and puts a marker in place of each URL's path and query.

```ts
type AnyValue = {
	stringValue?: string
	// OTLP JSON may leave out an empty list, so `values` is optional.
	arrayValue?: { values?: Array<AnyValue> }
	kvlistValue?: { values?: Array<{ key: string; value: AnyValue }> }
}
type Attribute = { key: string; value: AnyValue }

const DROPPED = new Set(["url.path", "url.query", "server.address"])
// The userinfo (`user:pass@`) is matched apart from the host, so it is never kept.
const URL_PATTERN = /\b(https?):\/\/(?:[^\s/?#@]*@)?([^\s/?#@]+)[^\s]*/g

const scrubUrl = (text: string) =>
	text.replace(URL_PATTERN, (url, scheme, host) =>
		url === `${scheme}://${host}` ? url : `${scheme}://${host}/[REDACTED]`,
	)

// Arrays and maps are walked all the way down, so a URL inside one is scrubbed too.
const scrubValue = (value: AnyValue): AnyValue =>
	value.stringValue !== undefined
		? { stringValue: scrubUrl(value.stringValue) }
		: value.arrayValue !== undefined
			? { arrayValue: { values: (value.arrayValue.values ?? []).map(scrubValue) } }
			: value.kvlistValue !== undefined
				? { kvlistValue: { values: scrubAttributes(value.kvlistValue.values ?? []) } }
				: value

const scrubAttributes = (attributes: Array<Attribute>): Array<Attribute> => {
	const removed = attributes.filter((a) => DROPPED.has(a.key)).map((a) => a.key)
	const kept = attributes
		.filter((a) => !DROPPED.has(a.key))
		.map((a) => ({ ...a, value: scrubValue(a.value) }))
	return removed.length === 0
		? kept
		: [
				...kept,
				{
					key: "maple.redacted.keys",
					value: { arrayValue: { values: removed.map((k) => ({ stringValue: k })) } },
				},
			]
}
```

Run `scrubAttributes` over each span's, event's and log record's `attributes`, and `scrubUrl` over span names, status messages and log bodies.

## What Maple does with redacted values

- **Span and log panels** show a lock chip in place of each marker and a row for each removed key. Copying a partly hidden value, such as a URL, copies it as it was stored, markers included.
- **Filters** are not offered on a wholly redacted value: every hidden value is the same marker, so filtering on it would match unrelated records.
- **Queries** see the stored text. `user.email = '[REDACTED:email]'` matches every hidden email, which is useful for counting how often a value was hidden.

Maple never tries to recover a hidden value. What the sender removed was never stored.

## Next steps

- [Ingest rules](/docs/ingestion/ingest-rules): drop, redact, or parse telemetry at Maple's ingest gateway.
- [OpenTelemetry conventions](/docs/concepts/otel-conventions): standard attributes Maple reads from spans and logs.
- [Browser SDK](/docs/session-replay/browser-sdk): privacy, masking, consent, and cookieless options in the browser.
