---
title: "Alert webhooks"
description: "The webhook destination contract: request headers, the JSON payload for each event, verifying the HMAC signature, retries, and idempotency."
group: "Reference"
order: 8
---

A webhook [notification destination](/docs/alerting/notification-destinations#webhook) sends every alert event to a URL you own. This page is the contract your endpoint can rely on.

## The request

Maple sends a `POST` with a JSON body and these headers:

| Header                 | Value                                                                    |
| ---------------------- | ------------------------------------------------------------------------ |
| `content-type`         | `application/json`                                                       |
| `x-maple-event-type`   | `trigger`, `resolve`, `renotify` or `test`                               |
| `x-maple-delivery-key` | A stable ID for this delivery. Retries reuse it; use it to deduplicate.  |
| `idempotency-key`      | A UUID for this delivery, the same on every attempt and every resend.    |
| `x-maple-signature`    | Hex HMAC-SHA256 of the raw body. Only sent when a signing secret is set. |

Respond with any `2xx` within **15 seconds**. The response body is ignored.

## Events

| Event      | Sent when                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------ |
| `trigger`  | An incident opens, after the rule's required number of consecutive breaching checks, and each time an [escalation chain](/docs/alerting/escalation-chains) step pages this destination |
| `renotify` | An incident is still breaching after the rule's re-notify interval (30 minutes by default) |
| `resolve`  | An incident closes, after the rule's required number of consecutive healthy checks         |
| `test`     | You press **Send test** on the destination, or under **Notify** in the rule editor         |

## Payload

```json
{
	"eventType": "trigger",
	"incidentId": "b6f1…",
	"incidentStatus": "open",
	"dedupeKey": "org_…:6f1c2a4e-…:checkout",
	"rule": {
		"id": "6f1c2a4e-…",
		"name": "Checkout error rate",
		"signalType": "error_rate",
		"severity": "critical",
		"groupKey": "checkout",
		"comparator": "gt",
		"threshold": 0.05,
		"thresholdUpper": null,
		"windowMinutes": 5,
		"severities": ["warning", "critical"]
	},
	"peakSeverity": "critical",
	"observed": { "value": 0.084, "sampleCount": 1250 },
	"template": null,
	"chart": { "url": "https://…" },
	"linkUrl": "https://app.maple.dev/alerts/…",
	"chatUrl": "https://app.maple.dev/alerts/6f1c2a4e-…",
	"sentAt": "2026-09-25T09:14:00.000Z",
	"event": {
		"specversion": "1.0",
		"type": "dev.maple.alert.lifecycle.trigger.v1",
		"…": "…"
	}
}
```

| Field                  | Description                                                                                                                                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eventType`            | Same as the `x-maple-event-type` header                                                                                                                                                                                                                                                                               |
| `incidentId`           | The incident this event belongs to. `null` for tests.                                                                                                                                                                                                                                                                 |
| `incidentStatus`       | `open` or `resolved`                                                                                                                                                                                                                                                                                                  |
| `dedupeKey`            | Stable across `trigger`, `renotify` and `resolve`. For a rule's incident it reads `<organization ID>:<rule.id>:<groupKey>`, so a later incident for the same rule and group reuses it. Use `incidentId` to thread one incident's events.                                                                              |
| `rule.id`              | The rule's internal ID, a UUID. This is not the `alrt_…` ID the [REST API](/docs/reference/api) returns for the same rule.                                                                                                                                                                                            |
| `rule.name`            | The rule's name                                                                                                                                                                                                                                                                                                       |
| `rule.signalType`      | `error_rate`, `p95_latency`, `p99_latency`, `apdex`, `throughput`, `builder_query` or `raw_query`; `uptime` for an uptime monitor, `slo_burn_rate` for an SLO burn-rate alert, `audit` for an audit log detection or an overdue security finding, `smart_alert` for a smart alert and `cost_budget` for a cost budget |
| `rule.severity`        | `warning` or `critical`                                                                                                                                                                                                                                                                                               |
| `rule.groupKey`        | The group that breached, such as a service name. `__total__` for an ungrouped rule.                                                                                                                                                                                                                                   |
| `rule.groupLabel`      | A readable name for the group, shown in place of `groupKey` when it is set: for example the service of a smart alert, or `Error budget` for an SLO budget alert. Absent otherwise.                                                                                                                                    |
| `rule.comparator`      | `gt`, `gte`, `lt`, `lte`, `eq`, `neq`, `between` or `not_between`                                                                                                                                                                                                                                                     |
| `rule.threshold`       | The threshold, or the lower bound for `between` and `not_between`                                                                                                                                                                                                                                                     |
| `rule.thresholdUpper`  | The upper bound for `between` and `not_between`, otherwise `null`                                                                                                                                                                                                                                                     |
| `rule.windowMinutes`   | The evaluation window                                                                                                                                                                                                                                                                                                 |
| `rule.severities`      | The severities of the rule's threshold tiers, such as `["warning", "critical"]`. May be absent                                                                                                                                                                                                                        |
| `peakSeverity`         | The highest severity the incident reached, or `null`                                                                                                                                                                                                                                                                  |
| `observed.value`       | The value the check measured                                                                                                                                                                                                                                                                                          |
| `observed.sampleCount` | How many data points the value was computed from                                                                                                                                                                                                                                                                      |
| `observed.detail`      | What the check saw, in words, such as `Status 503, expected 2xx`. Sent for uptime, SLO burn-rate, audit and cost budget alerts; absent otherwise.                                                                                                                                                                     |
| `template`             | The rule's rendered notification template, or `null`                                                                                                                                                                                                                                                                  |
| `chart`                | `url` of a chart image and/or a `sparkline`, or `null`                                                                                                                                                                                                                                                                |
| `linkUrl`              | The incident in the Maple dashboard                                                                                                                                                                                                                                                                                   |
| `chatUrl`              | Opens the alert rule in Maple (`/alerts/<rule.id>`), or the alerts list for a test                                                                                                                                                                                                                                    |
| `sentAt`               | ISO-8601 time the event was first generated. Retries keep the original value.                                                                                                                                                                                                                                         |
| `escalation`           | Only on a `trigger` from an escalation chain step: `chainId`, `chainName`, `step` of `stepCount` and `pass` of `passCount`, counted from 1 |
| `event`                | The same event as a [CloudEvents 1.0](https://cloudevents.io) envelope, for routers that speak CloudEvents                                                                                                                                                                                                            |

The body is identical for every destination's webhook, regardless of the rule's notification template. Treat unknown fields as additive: new fields can appear without notice.

### Error issue notifications

A destination listed in your organization's [error notification policy](/docs/errors/overview#change-the-policy) (**Settings → Automation → Error tracking notifications**) also receives error issue events: a new issue, a regression, a resolve, and optionally workflow changes and claims.

Error issue events carry the same headers and a smaller body: `eventType`, `incidentId`, `incidentStatus`, `dedupeKey`, `rule`, `observed`, `linkUrl`, `chatUrl`, `sentAt` and, when there is more to say, a top-level `detail`, without `event`, `template` or `chart`. In that body:

- `rule.id` is the issue ID.
- `rule.name` reads `<ExceptionType> in <service>`.
- `observed.value` is the occurrence count.
- `dedupeKey` starts with `error:`.
- Both `linkUrl` and `chatUrl` open the issue.

Issues escalated by triage arrive with `eventType: "escalation"` in the body and an extra `escalation` object describing the issue. The `x-maple-event-type` header on these requests reads `trigger`, so branch on the body's `eventType`.

Two more notifications use this smaller body, with `eventType: "trigger"`:

- **Smart alerts** arrive with `rule.signalType: "smart_alert"`. When the incident closes, each destination that got the trigger also gets a `resolve`. When Maple closes it, `observed.value` is `null`, `observed.detail` says why it closed, and the body adds `event`, `peakSeverity` and `chart` but leaves out `linkUrl` and `chatUrl`. When a person or an alert flow resolves it, the `resolve` has the full body above, with both links and `template`.
- **Overdue security findings** arrive with `rule.signalType: "audit"`, a `null` `incidentId` and a `rule.id` that reads `<source>:<finding key>`. No `resolve` follows.

## Verifying the signature

Set a **signing secret** on the destination and Maple signs each body. The signature is the lowercase hex HMAC-SHA256 of the **exact bytes** of the request body, keyed with the secret, with no prefix. Compute it over the raw body before parsing the JSON, and compare in constant time.

```ts
import { createHmac, timingSafeEqual } from "node:crypto"

export function isFromMaple(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
	if (!signature) return false
	const expected = createHmac("sha256", secret).update(rawBody).digest()
	const received = Buffer.from(signature, "hex")
	return received.length === expected.length && timingSafeEqual(received, expected)
}
```

```python
import hashlib, hmac

def is_from_maple(raw_body: bytes, signature: str | None, secret: str) -> bool:
    if not signature:
        return False
    expected = hmac.new(secret.encode(), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature)
```

The signature covers the body only, and the body carries no delivery timestamp you can trust for freshness, so a captured request could be replayed. Deduplicate on `x-maple-delivery-key` to make replays harmless.

## Retries and failures

| Your response                                  | What Maple does                                 |
| ---------------------------------------------- | ----------------------------------------------- |
| `2xx`                                          | Delivered                                       |
| `408`, `429`, `5xx`, timeout, connection error | Retries with backoff                            |
| `401`, `403`                                   | Fails without retrying (authentication problem) |
| `404`, `410`                                   | Fails without retrying (endpoint gone)          |
| Any other `4xx`                                | Fails without retrying (rejected)               |

Alert events are attempted up to **5 times**, about 1, 2, 4 and 8 minutes apart. Every retry carries the same body, `x-maple-delivery-key` and `idempotency-key`. **Send test** is attempted once, and each press gets its own keys.

Rarely, one attempt is sent twice: if Maple cannot record a delivery your endpoint accepted before its claim on the delivery runs out, another worker sends it again with the same `idempotency-key`. Treat a key you have already handled as delivered and answer `2xx`.

After **3 consecutive non-retryable failures**, the destination is disabled and the reason is shown on it under **Alerts → Routing**, in **Destinations**. Fix the endpoint and re-enable it; a successful delivery resets the count.

## Endpoint checklist

- Read the raw body, verify the signature, then parse.
- Return `2xx` quickly and do slow work asynchronously; anything past 15 seconds is a failed attempt.
- Deduplicate on `idempotency-key` (or `x-maple-delivery-key`); retries and the occasional repeat are normal.
- Group by `incidentId` to follow one incident from `trigger` to `resolve`. `dedupeKey` is reused when the same rule and group fire again later.
- Accept `test` events so **Send test** succeeds.
