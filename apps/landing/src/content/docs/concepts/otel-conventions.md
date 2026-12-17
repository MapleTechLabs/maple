---
title: "OpenTelemetry conventions"
description: "Maple's expected OpenTelemetry attributes, status codes, span kinds, and data model conventions."
group: "Concepts"
order: 1
---

Maple accepts telemetry over the OpenTelemetry Protocol (OTLP). This page describes the attributes and conventions Maple reads to build its dashboards, service map and analytics.

Maple stores every OTel attribute you send verbatim. A curated set gets special treatment: pre-extracted into indexed columns at ingest, exposed as short filter aliases, rendered as colored badges, used to draw the service map, or ranked higher in the log attribute chips. Most of these follow the [OpenTelemetry semantic conventions](https://opentelemetry.io/docs/specs/semconv/). If your SDK emits standard attributes, you usually don't need to do anything extra.

> **Audit with Claude Code:** `maple-audit` reviews an existing setup against these conventions per service, with severities, and fixes the gaps. See the [maple-audit skill](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-audit).

## Sending data

This page covers what to put on your telemetry. Endpoints, authentication headers, content types and the standard `OTEL_*` environment variables are in the [Ingest API reference](/docs/reference/ingest). To set up an SDK, start at [Instrument your application](/docs/instrumentation). For how OTLP works on the wire (HTTP versus gRPC, protobuf versus JSON, retries), read the [OTLP guide](/guides/otlp).

## Service identity

These attributes are the minimum every span needs. `service.name` is the primary axis Maple groups by. Without it, spans go to a synthetic `unknown_service` bucket.

| Attribute             | Example                | What Maple does with it                                                                                     |
| --------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| `service.name`        | `api`, `ingest`, `web` | **Required.** Primary grouping for services list, service map, dashboards, alerts. Filter alias: `service`. |
| `service.version`     | `1.4.2`, `c0b92f68`    | Per-version slices on service overview. Hidden from log chips but always queryable.                         |
| `service.namespace`   | `payments`             | Logical grouping above `service.name`. Hidden from log chips.                                               |
| `service.instance.id` | UUID per process       | Distinguishes replicas of the same service. Hidden from log chips.                                          |

## Deployment and version tracking

Tag every span with these and you get per-environment and per-version slices across the services table, service map and per-service overview.

| Attribute                     | Example                       | What Maple does with it                                                                             |
| ----------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `deployment.environment.name` | `production`                  | Filterable everywhere; per-env throughput / latency / error rate; environment chips in span detail. |
| `deployment.environment`      | `production`                  | Legacy alias, treated as the same value. Either spelling is accepted.                               |
| `vcs.ref.head.revision`       | `c0b92f68`                    | Git commit SHA. Enables release markers on charts and per-version metrics.                          |
| `vcs.repository.url.full`     | `https://github.com/acme/api` | Canonical repo URL. Links telemetry to source.                                                      |

`vcs.repository.url.full` and `vcs.ref.head.revision` are the OpenTelemetry semantic-convention keys. Use them exactly as named. Legacy spellings such as `deployment.commit_sha`, `git.repo` or `app.repo_url` are not read.

Set resource attributes via environment variable:

```bash
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,vcs.repository.url.full=https://github.com/acme/api,vcs.ref.head.revision=abc123"
```

In the search bar, `env`, `environment` and `commit_sha` are short aliases. See [Filter aliases](#filter-aliases) below.

## Span status codes

Maple stores span status codes as title-case strings. Maple's ingest converts the OTLP status enum on the way in:

| OTLP value | Stored as | Meaning                         |
| ---------- | --------- | ------------------------------- |
| `0`        | `"Unset"` | Default. No explicit status set |
| `1`        | `"Ok"`    | Explicitly marked successful    |
| `2`        | `"Error"` | Span encountered an error       |

Set status through your SDK's status API. You don't need to convert anything yourself.

Title case matters when you write SQL. `StatusCode = 'Error'` matches. Uppercase (`ERROR`) or lowercase (`error`) variants match zero rows. The **Advanced filter** keys `status.code` and `span.kind` accept any casing: `status.code = error` matches.

Only spans with status `Error` appear in error analytics.

## Span kinds

| Kind         | Description                          | How Maple uses it                                                                                         |
| ------------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `"Server"`   | Incoming request handler             | Throughput and error rate calculations. Callee side of a service map edge. Renders path-only HTTP routes. |
| `"Client"`   | Outgoing request to another service  | Caller side of a service map edge; database nodes; external dependencies. Renders host+path HTTP routes.  |
| `"Producer"` | Async message producer               | Caller side of a service map edge; messaging dependencies.                                                |
| `"Consumer"` | Async message consumer               | Throughput calculations. Callee side of a `Producer` edge.                                                |
| `"Internal"` | Default, synchronous in-process work | Trace detail view.                                                                                        |

`Client` spans get a small outgoing-arrow icon in HTTP labels and render their route as `host+path` so the destination is visible. `Server` spans render path-only. The [service map](#service-map) and a service's dependencies are built only from `Client` and `Producer` spans. A network call left on `Internal` does not appear on either.

## HTTP attributes

The most heavily instrumented namespace. Maple extracts three fields into indexed columns at write time, then renders method, route and status code in trace rows.

### Fast columns

Filtering on these scans a small column instead of doing a per-row map lookup. The legacy and current OTel semconv names map to the same column. The first non-empty source wins, so you don't need to migrate to get fast filtering.

| Attribute(s)                                    | Indexed column   |
| ----------------------------------------------- | ---------------- |
| `http.method`, `http.request.method`            | `HttpMethod`     |
| `http.route`, `url.path`, `http.target`         | `HttpRoute`      |
| `http.status_code`, `http.response.status_code` | `HttpStatusCode` |

### Method color pills

`http.method` / `http.request.method` drives a colored pill on the span row:

| Method  | Color     |
| ------- | --------- |
| GET     | Blue      |
| POST    | Orange    |
| PUT     | Green     |
| PATCH   | Gray      |
| DELETE  | Red       |
| HEAD    | Gray      |
| OPTIONS | Dark gray |

### Status badge tiers

`http.status_code` / `http.response.status_code` is rendered as a colored badge in the trace list:

| Status range | Tone         |
| ------------ | ------------ |
| 5xx          | Error (red)  |
| 4xx          | Warn (amber) |
| 3xx          | Blue         |
| 1xx–2xx      | Info (green) |

In log chips, the same key scores 95, just below `exception.*`. See [Attribute prominence scoring](#appendix-attribute-prominence-scoring).

### Route extraction and fallback chain

For full HTTP info, Maple tries each source in order until one matches:

- **Method:** `http.method` → `http.request.method` → span name (for example `http.server GET /path`, or bare `GET /path`).
- **Route on server spans:** `http.route` → `http.target` → `url.path`.
- **Route on client spans:** `http.route` → parsed `url.full` / `http.url` (host+path) → `server.address` / `net.peer.name` combined with `url.path` / `http.target`.
- **Status:** `http.status_code` → `http.response.status_code`.

If none of the route attributes are set, Maple falls back to the route in the span name.

So `url.full` (for example `https://api.stripe.com/v1/charges`) on a `Client` span is enough for route rendering. Emitting `http.route` is still preferred, because it's a semantic path (`/api/users/:id`) instead of a high-cardinality URL.

## Service map

The [service map](/docs/explore/service-map) draws a node for each service and each database, and an edge for the calls between them. Calls to external HTTP hosts, message queues and RPC services are not drawn on the map. They are listed on the service's **Dependencies** tab. Four rules make sure your spans show up correctly.

### 1. Service-to-service edges

Maple draws an edge when a `Client` or `Producer` span in one service has a child `Server` or `Consumer` span in another service, in the same trace. Two things make that work:

- The callee is instrumented, so it records its own `Server` or `Consumer` span.
- The caller propagates trace context (the `traceparent` header), so the callee's span becomes a child of the client span.

Instrumented HTTP and RPC clients do both for you. The [context propagation guide](/guides/opentelemetry-context-propagation) covers the cases they miss, such as message queues and custom transports.

```text
api:    GET /v1/users  (span.kind=Client, span_id=a1)
users:  GET /v1/users  (span.kind=Server, parent_span_id=a1)
                            └──> draws an edge api → users
```

`peer.service` does not draw map edges. If the callee is not instrumented, or the caller drops `traceparent`, no edge is drawn. The call shows up at most as an external dependency on the caller's **Dependencies** tab (see rule 3).

### 2. Database nodes

Set `db.system.name` and `db.namespace` on database `Client` spans. The legacy `db.system` spelling is also accepted. Maple keys each database node on the pair, so services that call the same database share one node.

```text
SELECT * FROM users  (span.kind=Client, db.system.name=postgresql, db.namespace=users_db)
                            └──> draws an edge api → postgresql users_db
```

Without `db.system.name`, the call is treated as an external HTTP or other dependency, not a database. Without `db.namespace`, Maple falls back to the legacy `db.name`, then to the host (`server.address`). With none of these set, every database behind that driver collapses into one node.

### 3. External dependencies

Other outbound `Client` and `Producer` spans become external dependencies. They are listed on the calling service's **Dependencies** tab, not drawn on the map. Maple names each one from these attributes:

| Call type   | Attributes                                       | Dependency name                                        |
| ----------- | ------------------------------------------------ | ------------------------------------------------------ |
| Messaging   | `messaging.system`, `messaging.destination.name` | Destination name, or the system if missing             |
| RPC         | `rpc.system.name`, `rpc.method`                  | Service part of `rpc.method`, or the system if missing |
| HTTP, other | `server.address`, `url.full`, `peer.service`     | Host, or `peer.service` when the span has no host      |

HTTP client instrumentation sets `server.address` automatically. Without it, Maple reads the host from `net.peer.name`, `http.host`, then `url.full`. A port is dropped, so `api.example.com:443` and `api.example.com` are one dependency. The older `rpc.system` and `rpc.service` are also accepted. A JSON-RPC call is named by `rpc.service` or by its system, because its methods (`tools/call`) hold no service. Set `peer.service` on a client span that has none of these, such as a call made through an SDK that hides the transport, and it becomes the dependency name.

### 4. Pick canonical names

Keep `messaging.system`, `rpc.system.name` and `peer.service` values spelled the same across services. If one service emits `messaging.system=kafka` and another emits `Kafka`, they become separate dependencies. Use the OpenTelemetry well-known values where one exists.

Database systems are the exception. Maple lowercases `db.system.name` and folds the older values into the current ones, so `PostgreSQL`, `postgres` and `postgresql`, or `mssql` and `microsoft.sql_server`, are one node.

## Database queries

Besides the service map, these attributes drive the log chips and the AI error-debug prompt context.

| Attribute                                   | What Maple does with it                                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `db.system.name` (legacy `db.system`)       | Scored 70 in log chips; with `db.namespace`, keys the service map database node; highlighted in log chips. |
| `db.namespace`                              | Names the database node on the service map.                                                                |
| `db.query.text` (legacy `db.statement`)     | Scored 70; rendered in span detail; included as context in the error-debug prompt.                         |
| `db.operation.name` (legacy `db.operation`) | Scored 70 (for example `"SELECT"`, `"INSERT"`).                                                            |

## Caching

Maple detects a cache span when `cache.system` or `cache.result` is present. On a cache span, the trace UI renders a hit/miss badge and an operation pill (GET / SET / DELETE) on the span row.

| Attribute                | Example                | What Maple does with it                                                       |
| ------------------------ | ---------------------- | ----------------------------------------------------------------------------- |
| `cache.system`           | `redis`, `memcached`   | Identifies the cache backend; presence triggers cache-span detection.         |
| `cache.result`           | `hit` \| `miss`        | Drives the hit/miss badge color; presence also triggers cache-span detection. |
| `cache.name`             | `user-sessions`        | Logical cache name shown in span detail.                                      |
| `cache.operation`        | `GET`, `SET`, `DELETE` | Drives the operation pill color.                                              |
| `cache.lookup_performed` | `true` \| `false`      | Whether a lookup was actually executed (string, not bool).                    |

## Errors and exceptions

These attributes drive the error banner in the log detail panel and the highest-priority chip on every log row.

| Attribute           | What Maple does with it                                              |
| ------------------- | -------------------------------------------------------------------- |
| `exception.message` | Banner body. Falls back to `error.message`, then to the log body.    |
| `exception.type`    | Monospace badge beside the banner title. Falls back to `error.type`. |
| `error.message`     | Same as `exception.message` (legacy fallback).                       |
| `error.type`        | Same as `exception.type` (legacy fallback).                          |

Any attribute matching `exception.*` scores 100 (top of the log chips) and is highlighted in red.

If the message runs past 3 lines or 160 characters, the banner collapses by default and shows a **Show more** toggle.

## RPC

For gRPC and other RPC frameworks.

| Attribute              | What Maple does with it                                                     |
| ---------------------- | --------------------------------------------------------------------------- |
| `rpc.system`           | Names RPC dependencies when `rpc.service` is missing.                       |
| `rpc.service`          | Scored 68 in log chips (highlighted). Names RPC dependencies.               |
| `rpc.method`           | Scored 68 in log chips (highlighted).                                       |
| `rpc.grpc.status_code` | Scored 90 (just below HTTP status). Non-zero values are highlighted in red. |

## User identity

These attributes promote user and customer context to the log chips, so it's visible on every log row.

| Attribute                                             | What Maple does with it                      |
| ----------------------------------------------------- | -------------------------------------------- |
| `user.id`, `enduser.id`, `customer.id`, `customer_id` | All scored 66 in log chips (equal priority). |

## Logs

### Severity levels

`SeverityText` drives the per-row text color in the log list and the trace detail timeline.

| SeverityText | SeverityNumber | Display treatment            |
| ------------ | -------------- | ---------------------------- |
| `TRACE`      | 1-4            | Muted gray                   |
| `DEBUG`      | 5-8            | Subtle secondary             |
| `INFO`       | 9-12           | Standard neutral             |
| `WARN`       | 13-16          | Amber warning                |
| `ERROR`      | 17-20          | Red error + detail banner    |
| `FATAL`      | 21-24          | Red critical + detail banner |

`ERROR` and `FATAL` severities also show the error banner at the top of the log detail panel.

### Trace correlation

Logs are automatically correlated with traces when `TraceId` and `SpanId` fields are present. Most OTel SDKs inject these fields when a span is active.

## Kubernetes and infrastructure

Kubernetes resource attributes power the service map's pod-count badges and the Infrastructure pages. The `maple-k8s-infra` Helm chart sets most of these for you via the OTel operator and the `k8sattributes` processor.

### Workload identity (joins to `service.name`)

| Attribute              | What Maple does with it                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `k8s.deployment.name`  | Primary workload identity. With `k8s.namespace.name`, joins to `service.name` for infrastructure data. |
| `k8s.statefulset.name` | Same join, for stateful workloads.                                                                     |
| `k8s.daemonset.name`   | Same join, for DaemonSets.                                                                             |
| `k8s.job.name`         | Job filter and pod detail on the Infrastructure pages. Not part of the service join.                   |
| `k8s.cluster.name`     | Cluster shown on the Infrastructure pages. Not part of the service join.                               |

### Promoted to log chips

Resource attributes normally stay out of log chips. These are the exceptions, along with `deployment.environment`.

| Attribute            | What Maple does with it          |
| -------------------- | -------------------------------- |
| `k8s.pod.name`       | Promoted to log attribute chips. |
| `k8s.namespace.name` | Promoted to log attribute chips. |
| `cloud.region`       | Promoted to log attribute chips. |

### Node detail metadata

| Attribute             | What Maple does with it                                                       |
| --------------------- | ----------------------------------------------------------------------------- |
| `k8s.node.name`       | Required to match node metrics from kubelet; node-list and node-detail views. |
| `k8s.node.uid`        | Display in node metadata panel.                                               |
| `k8s.pod.uid`         | Used to count distinct pods per workload.                                     |
| `k8s.kubelet.version` | Display in node metadata panel.                                               |
| `container.runtime`   | Display in K8s node metadata (containerd, cri-o, etc.).                       |

## Cloud and platform badges

These set the platform badge and runtime icon next to a service on the service map. SDKs running on common platforms detect most of them automatically. The keys are listed here so self-instrumenters can match.

| Attribute              | Example values                                    | What Maple does with it                                                                                                  |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `cloud.provider`       | `cloudflare`                                      | `cloudflare` sets the Cloudflare badge.                                                                                  |
| `cloud.platform`       | `cloudflare.workers`, `aws_lambda`                | `cloudflare.workers` sets the Cloudflare badge; `aws_lambda` sets the Lambda badge.                                      |
| `cloud.region`         | `us-west-2`, `iad1`                               | Promoted to log chips (see Kubernetes section above).                                                                    |
| `process.runtime.name` | `nodejs`, `bun`, `deno`, `workerd`, `rust`, `jvm` | Runtime mark on the service map.                                                                                         |
| `faas.name`            | Lambda function name, Worker script name          | Any value sets the Lambda badge unless the service is on Cloudflare. Matches Cloudflare Worker scripts to their service. |
| `faas.version`         | Function version / revision                       | Shown as the script version on Cloudflare Workers.                                                                       |

A service with `k8s.pod.name` or `k8s.deployment.name` gets the Kubernetes badge. Cloudflare takes precedence over Lambda, and Lambda over Kubernetes.

`nodejs`, `bun`, `deno`, `workerd`, `rust`, `python` (or `cpython`), `ruby` and the JVM (`jvm`, `java`, or the OTel-canonical `OpenJDK Runtime Environment`) render as their logo next to the service name. `go`, `dotnet`, `php` and anything unrecognized render as a short text chip, because their logos are wordmarks that are unreadable at icon size. A runtime the platform badge already implies (`workerd` on a Cloudflare service) is not shown a second time.

Common aliases are folded together (`node`/`nodejs`, `go`/`golang`). Keep the value consistent across services on the same runtime anyway. An unlisted variant falls through to the text chip, and one fleet ends up wearing two different marks.

## Filter aliases

In Maple's WHERE-clause **Advanced filter** (`F` on the trace list and log explorer, plus dashboard widgets), you can type a short alias and it resolves to the canonical attribute:

| Alias                | Resolves to                                       |
| -------------------- | ------------------------------------------------- |
| `service`            | `service.name`                                    |
| `span`               | `span.name`                                       |
| `environment`, `env` | `deployment.environment`                          |
| `commit_sha`         | `vcs.ref.head.revision`                           |
| `root.only`          | `root_only` (synthetic boolean, root spans only)  |
| `errors_only`        | `has_error` (synthetic boolean, error spans only) |

So `env = "production"` and `deployment.environment = "production"` mean the same thing. Pick whichever is shorter.

## Reserved namespace

`maple_*` is reserved for Maple platform internals (org routing, ingest auth keys). Do not use this prefix for your own attributes. The UI hides anything starting with `maple_` from log attribute chips.

## Attributes Maple hides from log chips

These are stored on the row but left out of the log attribute chips, because they're noisy or already shown elsewhere (in the service column, for example):

- `service.name`, `service.namespace`, `service.instance.id`, `service.version`
- `telemetry.sdk.*`
- `process.runtime.*`, `process.executable.*`
- `os.*`
- `host.arch`, `host.name`
- `maple_*`

The data is still queryable. You can filter or group by these attributes in the search bar.

## Appendix: attribute prominence scoring

Each log row shows every attribute that isn't hidden as a chip, ordered by score. Higher score comes first.

| Score | Attributes                                                                                          |
| ----- | --------------------------------------------------------------------------------------------------- |
| 100   | `error`, `exception`, `exception.*` (anything)                                                      |
| 95    | `http.status_code`, `http.response.status_code`                                                     |
| 90    | `rpc.grpc.status_code`, `rpc.response.status_code`                                                  |
| 80    | `http.method`, `http.request.method`                                                                |
| 70    | `db.system.name`, `db.system`, `db.query.text`, `db.statement`, `db.operation.name`, `db.operation` |
| 68    | `rpc.system.name`, `rpc.service`, `rpc.method`                                                      |
| 66    | `user.id`, `enduser.id`, `customer.id`, `customer_id`                                               |
| 60    | `duration_ms`, `latency_ms`, `http.duration`                                                        |
| 55    | `http.url`, `url.full`, `http.route`, `url.path`                                                    |
| 40    | Other `http.*`, `url.*`                                                                             |
| 38    | Other `db.*`                                                                                        |
| 36    | Other `rpc.*`                                                                                       |
| 34    | `messaging.*`                                                                                       |
| 32    | Other `user.*`, `enduser.*`                                                                         |
| 25    | Anything with a dot (`namespace.key`)                                                               |
| 20    | Bare keys (no namespace)                                                                            |

Resource attributes appear in chips only if they're in the promoted set (`deployment.environment`, `deployment.environment.name`, `k8s.pod.name`, `k8s.namespace.name`, `cloud.region`). A promoted resource attribute scores 10 lower than the same key on the log itself.

## Metrics

Maple accepts OTLP metrics at `/v1/metrics`: sums (counters), gauges, histograms and exponential histograms. A Summary is stored as two sums, `<name>_count` and `<name>_sum`, and a gauge named `<name>` with a `quantile` attribute. [Maple Local](/docs/local-mode) drops Summary points.

Every unique combination of attribute values on a metric is its own time series. Keep IDs, raw URLs and other unbounded values off metric attributes; the [metric cardinality guide](/guides/metric-cardinality) shows how to find and fix them.

For exact RED (rate, error, duration) metrics alongside sampled traces, derive metrics from every span with the Collector's SpanMetrics connector before sampling. See [Exact counts with SpanMetrics](/docs/concepts/sampling-throughput#exact-counts-with-spanmetrics).

## Data retention

How long each signal is kept depends on your plan. See [Retention](/docs/reference/retention).

## Next steps

- [Instrument your application](/docs/instrumentation): OpenTelemetry setup guides by language and runtime.
- [Traces](/docs/explore/traces): filter traces using canonical attributes and aliases.
- [Service map](/docs/explore/service-map): how `db.system.name` and trace context build the dependency graph.
- [Redaction and privacy](/docs/ingestion/redaction): scrub sensitive attributes before export.
