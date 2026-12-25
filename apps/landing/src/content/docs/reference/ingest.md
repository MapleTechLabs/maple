---
title: "OTLP Ingest API"
description: "Send OTLP traces, logs, and metrics over HTTP or gRPC to Maple's ingest gateway: endpoints, auth headers, compression, batch limits, and status codes."
group: "Reference"
order: 3
navLabel: "Ingest API"
---

Every signal reaches Maple through one OTLP gateway. Any OpenTelemetry SDK or Collector that exports OTLP over HTTP or gRPC works without a Maple-specific exporter.

|              |                                                                                       |
| ------------ | ------------------------------------------------------------------------------------- |
| Base URL     | `https://ingest.maple.dev`, or your [region's](/docs/reference/regions) ingest host   |
| Protocol     | OTLP over HTTP (`POST`), or OTLP over gRPC on port 443 (see [gRPC](#grpc))            |
| Auth         | `Authorization: Bearer maple_pk_…` (or `maple_sk_…`, or a `maple_src_…` source token) |
| Encodings    | Protobuf (recommended) or JSON, optionally gzip                                       |
| Max body     | 20 MiB per request, measured on the compressed body; 160 MiB once decompressed        |
| Request time | 30 seconds per request                                                                |

## Endpoints

| Path                        | Payload                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `POST /v1/traces`           | OTLP `ExportTraceServiceRequest`                                                   |
| `POST /v1/logs`             | OTLP `ExportLogsServiceRequest`                                                    |
| `POST /v1/metrics`          | OTLP `ExportMetricsServiceRequest`                                                 |
| `POST /v1/profiles`         | OTLP [profiles](#profiles) `ExportProfilesServiceRequest` (development version 1)  |
| `POST /v1/prometheus/write` | Prometheus [remote write](/docs/integrations/prometheus#remote-write) 1.0          |
| `POST /v1/events`           | [Product events](/docs/product-events/api)                                         |
| `POST /v1/sessionReplays/*` | Session replay chunks, sent by the [browser SDK](/docs/session-replay/browser-sdk) |
| `POST /v1/sessionEvents`    | Session timeline events, sent by the browser SDK                                   |

Use the ingest host of your organization's [region](/docs/reference/regions). A key from one region is rejected by the other.

The gateway also answers two unauthenticated health checks:

| Path          | Answers                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------- |
| `GET /health` | `200 OK` while the gateway process is running                                                       |
| `GET /ready`  | `200 READY` once the gateway can look up ingest keys, `503` until then. Use it as a readiness probe |

### Integration endpoints

Some integrations send data to their own paths on the same host. Maple sets these up when you connect the integration, so you do not call them yourself.

| Path                                                                     | Set up by                                                                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /v1/logpush/gcp/{id}`                                              | [Google Cloud](/docs/integrations/gcp) log forwarding (Pub/Sub push)                                                                             |
| `POST /v1/logpush/vercel`, `/v1/vercel/ai-gateway`, `/v1/vercel/{drain}` | [Vercel](/docs/integrations/vercel) drains                                                                                                       |
| `POST /v1/firehose/aws/{id}`                                             | [AWS](/docs/integrations/aws) metric streams (Firehose delivery stream)                                                                          |
| `POST /v1/logpush/cloudflare/http_requests/{id}`                         | Cloudflare Logpush jobs created before the [Cloudflare](/docs/integrations/cloudflare) integration moved to OAuth. New connections do not use it |

A standard exporter appends the signal path itself:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="https://ingest.maple.dev"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20maple_pk_…"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"   # or grpc
```

Encode the space after `Bearer` as `%20` in `OTEL_EXPORTER_OTLP_HEADERS` (per the OTLP environment variable spec), or use `x-maple-ingest-key=maple_pk_…` which has no spaces.

## gRPC

The same host also serves the OTLP gRPC services for traces, logs and metrics (`opentelemetry.proto.collector.{trace,logs,metrics}.v1.*Service/Export`). Point a gRPC exporter at the base URL with no port, `https://ingest.maple.dev`, and it connects over TLS on port 443. Do not add port `4317`.

Send the key as `authorization: Bearer maple_pk_…` metadata (or `x-maple-ingest-key`). `OTEL_EXPORTER_OTLP_HEADERS` sets it for you. Messages may be gzip-compressed.

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="https://ingest.maple.dev"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20maple_pk_…"
export OTEL_EXPORTER_OTLP_PROTOCOL="grpc"
```

Failures come back as gRPC status codes instead of HTTP ones:

- An invalid key is `UNAUTHENTICATED` (16).
- A signal the source token does not allow is `PERMISSION_DENIED` (7).
- Rate limits, a reached plan limit and an oversized request are `RESOURCE_EXHAUSTED` (8).
- A malformed request, or a batch whose stored rows would be too large, is `INVALID_ARGUMENT` (3).
- An unsupported `grpc-encoding` is `UNIMPLEMENTED` (12).
- Temporary server-side failures are `UNAVAILABLE` (14), which exporters retry.
- A batch that cannot be encoded for storage is `INTERNAL` (13), which exporters do not retry.

The status message says what went wrong.

Product events, session replays, session events and profiles are HTTP only.

## Authentication

Send your ingest key on every request, either as a Bearer token or in the `x-maple-ingest-key` header. The `Bearer` prefix is case-insensitive.

```http
Authorization: Bearer maple_pk_…
x-maple-ingest-key: maple_pk_…
```

Ingest keys can only send data, and each belongs to one organization. Use the **public** key (`maple_pk_…`) in browsers and mobile apps, where it ships to end users, and the **private** key (`maple_sk_…`) on servers. Find both under **Settings → Ingestion** in the dashboard. [Authentication](/docs/reference/authentication#ingest-keys) explains the difference.

A source you connect under **Sources** can instead use its own [source token](/docs/reference/authentication#source-tokens) (`maple_src_…`), which may allow only some signals, expire, be paused or carry a rate limit.

The literal key `MAPLE_TEST` is accepted and returns `200`, but the data is discarded. Use it in CI or example code where you want the exporter to run without sending anything.

## Content types and compression

| `Content-Type`                                   | Read as       |
| ------------------------------------------------ | ------------- |
| `application/x-protobuf`, `application/protobuf` | OTLP protobuf |
| `application/octet-stream`                       | OTLP protobuf |
| anything containing `json` (`application/json`)  | OTLP JSON     |
| header missing                                   | OTLP protobuf |
| anything else                                    | `415`         |

For compression, send `Content-Encoding: gzip`. Omit the header (or send `identity`) for an uncompressed body. **gzip is the only compression supported.** `zstd`, `deflate` and `br` are rejected with `415`, so set your exporter's compression to `gzip` or `none`.

`/v1/prometheus/write` is the exception: its body is always a snappy-compressed `prometheus.WriteRequest`, as the remote write protocol defines. It also reads the ingest key from the basic-auth password, for senders that authenticate that way.

## Profiles

`/v1/profiles` (also served at `/v1development/profiles`) takes the OTLP profiles signal, which OpenTelemetry still marks as in development. Send protobuf or JSON, optionally gzip, with the same keys as other signals. If the sender sets the `otlp-profiles-development-version` header, it must be `1`; any other version gets `400`. An organization whose plan does not include profiles gets `402`. See [Continuous profiling](/docs/explore/profiles) for SDK and Collector setup.

## Browsers

The gateway answers CORS preflights from any origin, so a browser can export directly. Allowed request headers are `Authorization`, `Content-Type`, `Content-Encoding`, `x-maple-ingest-key`, the `x-maple-*` headers the browser SDK sends, and the W3C trace context headers `traceparent`, `tracestate` and `baggage`, which fetch instrumentation may add to every request. Scripts can read the `Retry-After` response header; wait that long before you retry.

## Status codes

On the OTLP paths, a protobuf request gets its error as a protobuf `google.rpc.Status`, as OTLP/HTTP asks. Every other error the gateway itself raises carries a JSON body with the same envelope as the [Maple API](/docs/reference/api#errors), beside the `code` and `message` of the OTLP status when the request was OTLP/JSON:

```json
{
	"error": {
		"_tag": "@maple/ingest/OrgQueueThrottled",
		"type": "rate_limit_error",
		"code": "ingest_queue_throttled",
		"title": "Ingest queue full for this org",
		"message": "This org's ingest queue is at capacity. No data was written; resend this batch after the suggested delay.",
		"retryable": true,
		"recovery": "retry",
		"retry_after_seconds": 1
	}
}
```

| Field                 | Meaning                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `_tag`                | The exact failure, stable across releases. Branch on this                                                                                        |
| `type`                | The status family: `invalid_request_error`, `authentication_error`, `permission_error`, `payment_error`, `rate_limit_error` or `api_error` (5xx) |
| `code`                | The short code in the table below                                                                                                                |
| `title`, `message`    | Human-readable text                                                                                                                              |
| `retryable`           | Whether resending the same batch can succeed                                                                                                     |
| `recovery`            | `fix_request`, `reauthenticate`, `retry` or `contact_support`                                                                                    |
| `retry_after_seconds` | Present when a retry makes sense. The same value is in the `Retry-After` header                                                                  |

A successful request returns `200`: the batch is accepted and durably queued. Checks run roughly in the order below, so a request fails on the first one it trips.

| Status | Code                            | Tag                                    | Cause                                                                                                               | Retry?                                   |
| ------ | ------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `401`  | `ingest_unauthorized`           | `@maple/ingest/Unauthorized`           | Missing, malformed or unknown ingest key, or a key sent to the other region's ingest                                | No. Fix the key                          |
| `401`  | `ingest_key_expired`            | `@maple/ingest/IngestKeyExpired`       | The source token is past its expiry                                                                                 | No. Issue a new token                    |
| `403`  | `ingest_signal_not_allowed`     | `@maple/ingest/SignalNotAllowed`       | The source token does not allow this signal                                                                         | No                                       |
| `429`  | `ingest_key_rate_limited`       | `@maple/ingest/IngestKeyRateLimited`   | The source token, or the public ingest key, is over its requests-per-second limit                                   | Yes, after 1 s                           |
| `429`  | `ingest_rate_limited`           | `@maple/ingest/RateLimited`            | More than 1,000 requests in flight for your organization                                                            | Yes, after 1 s                           |
| `413`  | `ingest_payload_too_large`      | `@maple/ingest/PayloadTooLarge`        | Body over 20 MiB compressed, or over 160 MiB once decompressed                                                      | No. Send smaller batches                 |
| `413`  | `ingest_row_expansion`          | `@maple/ingest/RowExpansion`           | The stored rows would be more than 512 times the decompressed batch (see [Batching](#batching))                     | No. Shorten shared attributes            |
| `413`  | `ingest_rows_exceed_queue`      | `@maple/ingest/RowsExceedQueue`        | The stored rows would be more than your organization's ingest queue holds (1 GiB)                                   | No. Send smaller batches                 |
| `413`  | `ingest_rules_scan_budget`      | `@maple/ingest/IngestRulesScanBudget`  | Your organization's [ingest rules](/docs/reference/limits#ingest-rules) need more scanning than one request may use | No. Send smaller batches                 |
| `415`  | `ingest_unsupported_media_type` | `@maple/ingest/UnsupportedMediaType`   | Unknown `Content-Type` or `Content-Encoding`                                                                        | No. Fix the exporter config              |
| `400`  | `ingest_bad_request`            | `@maple/ingest/BadRequest`             | Invalid gzip, a body that is not valid OTLP, or a malformed product event, session event or replay header           | No                                       |
| `400`  | `ingest_replay_body_not_gzip`   | `@maple/ingest/ReplayBodyNotGzip`      | A session replay chunk that is not a gzip stream                                                                    | No                                       |
| `402`  | `ingest_plan_limit_reached`     | `@maple/ingest/PlanLimitReached`       | No active subscription, or the plan's limit is reached                                                              | No. Check **Settings → Billing & usage** |
| `429`  | `ingest_queue_throttled`        | `@maple/ingest/OrgQueueThrottled`      | Your organization's ingest queue is full. Nothing was written                                                       | Yes, after 1 s                           |
| `429`  | `ingest_export_lane_full`       | `@maple/ingest/ExportLaneBackpressure` | The write path for your organization is backed up. Nothing was written                                              | Yes, after 2 s                           |
| `503`  | `ingest_unavailable`            | `@maple/ingest/ServiceUnavailable`     | Key lookup or another dependency is temporarily unavailable                                                         | Yes, after 5 s                           |
| `503`  | `ingest_queue_unavailable`      | `@maple/ingest/QueueUnavailable`       | The batch could not be written to the durable queue (see [Batching](#batching) for large batches)                   | Yes, after 5 s                           |
| `503`  | `ingest_collector_unavailable`  | `@maple/ingest/CollectorUnavailable`   | An upstream collector failed or its response could not be read                                                      | Yes, after 5 s                           |
| `503`  | `ingest_request_timeout`        | `@maple/ingest/RequestTimeout`         | The request took longer than 30 seconds                                                                             | Yes, after 5 s                           |
| `503`  | `ingest_rules_unavailable`      | `@maple/ingest/IngestRulesUnavailable` | Your organization's ingest rules could not be loaded. The batch is refused rather than stored without them          | Yes, after 5 s                           |
| `503`  | `ingest_decode_busy`            | `@maple/ingest/DecodeBusy`             | The gateway is busy with other requests. Nothing was written                                                        | Yes, after 1 s                           |
| `503`  | `ingest_server_overloaded`      | `@maple/ingest/ServerOverloaded`       | The gateway is over its request capacity. Nothing was written                                                       | Yes, after 1 s                           |
| `400`  | `ingest_encode_failed`          | `@maple/ingest/PayloadEncodeFailed`    | The batch could not be encoded for storage. Resending the same batch fails the same way                             | No. Contact support                      |
| `500`  | `ingest_internal_error`         | `@maple/ingest/InternalError`          | Unexpected gateway error                                                                                            | No. Contact support                      |

OpenTelemetry SDKs and the Collector already retry `429` and `503` with backoff, and drop on other `4xx` codes. That is the right behavior for every code above.

## Batching

A request is limited by its compressed size (20 MiB), not its span or record count. The default batch sizes of the OpenTelemetry SDKs (512 spans or log records per export) and of the Collector's `batch` processor (8,192 items) stay far below that. If you raise them and a batch reaches the limit, the gateway answers `413` and the exporter drops the whole batch.

Every stored row carries its resource and scope attributes, so a batch is stored as several times its decompressed size: 3 to 13 times for typical telemetry, and up to about 200 times when a long resource attribute, such as a JVM command line, sits on many small items. The gateway builds and stores the rows in pieces, so a large batch needs no more memory than a small one.

Two limits still apply to the rows, and both are checked before anything is stored:

- A batch whose rows would come to more than 512 times its decompressed size is refused with `413 ingest_row_expansion`. Shorten the shared attributes or send fewer items per resource. (Dedicated Enterprise ingest gateways configure this ratio with `INGEST_MAX_ROW_EXPANSION`, default `512`.)
- A batch whose rows are more than your organization's ingest queue holds (1 GiB; `INGEST_ORG_QUEUE_MAX_BYTES` on dedicated Enterprise gateways) is refused with `413 ingest_rows_exceed_queue`. Send smaller batches.

Dedicated Enterprise gateways also refuse rows larger than one write-ahead log lane (`INGEST_QUEUE_MAX_BYTES` divided by twice the shard count), which can be the lower limit on a host with many CPUs. These `INGEST_*` variables apply only to dedicated gateway deployments, not the single-container [self-hosted Maple](/docs/self-hosting) image.

The queue room for a batch's rows is reserved before its first piece is stored, so `429` and `ingest_decode_busy` mean nothing was written. A batch stored in several pieces can still fail part way through if the durable queue fails a write or the request times out. The error then says how many pieces were already stored; those are kept, so resending the batch stores them a second time.

## Related

- [OTLP guide](/guides/otlp): how the protocol works and how to export it
- [OpenTelemetry Collector guide](/guides/opentelemetry-collector): run a Collector in front of Maple
- [Collector recipes](/docs/reference/collector-recipes): receive Zipkin, Jaeger, Loki, StatsD, syslog, Fluent and Datadog data and forward it to Maple
- [Sampling guide](/guides/opentelemetry-sampling): send less data without losing the traces that matter
- [OpenTelemetry conventions](/docs/concepts/otel-conventions): the attributes Maple reads from what you send
- [Instrumentation guides](/docs/instrumentation): per-language exporter setup
- [Limits](/docs/reference/limits): query ranges, SQL and API rate limits
- [Regions](/docs/reference/regions): US and EU hosts
