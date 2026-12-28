---
title: "Prometheus API and Grafana"
description: "Query Maple metrics with PromQL through the Prometheus HTTP API, and add Maple to Grafana as a Prometheus data source."
group: "Reference"
order: 7.5
navLabel: "Prometheus API"
---

Maple serves the Prometheus HTTP query API over your metrics. Grafana, and any other tool that speaks to Prometheus, can query Maple with PromQL.

|                |                                                                                |
| -------------- | ------------------------------------------------------------------------------ |
| URL (US)       | `https://api.maple.dev/v2/metrics/prometheus`                                  |
| URL (EU)       | `https://api.eu.maple.dev/v2/metrics/prometheus`                               |
| Auth           | `Authorization: Bearer maple_ak_…`, or Basic auth with the key as the password |
| Required scope | `metrics:read`                                                                 |
| Rate limit     | 600 requests per minute per API key                                            |

## Connect Grafana

1. Create an [API key](/docs/reference/authentication) with the `metrics:read` scope.
2. In Grafana, go to **Connections > Data sources > Add data source** and pick **Prometheus**.
3. Set **Prometheus server URL** to `https://api.maple.dev/v2/metrics/prometheus` (or the EU URL).
4. Add the key in one of two ways:
    - Under **HTTP headers**, add a header named `Authorization` with the value `Bearer <your API key>`.
    - Or turn on **Basic authentication**, enter any username, and paste the API key as the **Password**.
5. Leave **HTTP method** on POST, or pick GET. Both work.
6. Under **Performance**, set **Prometheus type** to Prometheus and **Prometheus version** to 3.x.
7. Click **Save & test**.

Grafana's metric browser, label filters and query builder read the same API, so metric and label names autocomplete.

### One key for every viewer

Grafana sends the data source's key with every query, whoever is looking at the dashboard. All viewers share that key's 600 requests per minute, and every query is recorded in Maple's audit log as that key.

A dashboard with many panels and template variables makes one request per panel and variable on each refresh, so a busy dashboard with a short refresh interval can reach the limit. Past it, Maple answers `429` with a `Retry-After` header and Grafana shows the error on the panel.

Use a dedicated key per Grafana instance, and a longer refresh interval on large dashboards.

### Provisioning

To set the data source up from a file, put this in Grafana's `provisioning/datasources/` directory with the key in the `MAPLE_API_KEY` environment variable:

```yaml
apiVersion: 1
datasources:
    - name: Maple
      type: prometheus
      access: proxy
      url: https://api.maple.dev/v2/metrics/prometheus
      jsonData:
          httpMethod: POST
          prometheusType: Prometheus
          prometheusVersion: 3.5.0
          httpHeaderName1: Authorization
      secureJsonData:
          httpHeaderValue1: Bearer ${MAPLE_API_KEY}
```

With Basic authentication instead of the header:

```yaml
apiVersion: 1
datasources:
    - name: Maple
      type: prometheus
      access: proxy
      url: https://api.maple.dev/v2/metrics/prometheus
      basicAuth: true
      basicAuthUser: maple
      jsonData:
          httpMethod: POST
          prometheusType: Prometheus
          prometheusVersion: 3.5.0
      secureJsonData:
          basicAuthPassword: ${MAPLE_API_KEY}
```

Basic auth is accepted only on the Prometheus API. The username is ignored, and the password must be a Maple API key; a session token or a malformed header is refused with `401`.

## Metric and label names

OpenTelemetry metrics get the names the Prometheus OTLP translation gives them: dots become underscores, the unit is added as a suffix, and monotonic sums end in `_total`. A sum `http.server.requests` is `http_server_requests_total`, and a histogram `http.server.duration` in seconds is `http_server_duration_seconds_bucket`, `_count` and `_sum`. The stored OpenTelemetry name also works.

Attributes become labels the same way (`http.route` is `http_route`). `job` is the service name, prefixed with `service.namespace/` when the service sets one, and `instance` is `service.instance.id`.

### target_info

`target_info` is the series OpenTelemetry's Prometheus mapping defines for resource attributes: its value is 1, and its labels are `job`, `instance` and the resource's attributes. Maple builds it from the resources that report metrics, so a query can add a resource attribute to any metric:

```promql
rate(http_server_requests_total[5m])
  * on (job, instance) group_left (k8s_cluster_name, service_version) target_info
```

Select it by its exact name: a regex or a selector without a name does not include it. A resource has a `target_info` series only when it carries attributes beyond `service.name`, `service.namespace` and `service.instance.id`. Its samples are the first and the last report of each resource in every five minutes, so the plain selector `target_info` is present wherever the resource's metrics are, but `count_over_time(target_info[1h])` counts those samples and not the resource's datapoints. A range selector shorter than five minutes can find no sample at all: `last_over_time(target_info[1m])` evaluated in the middle of a five minute block returns nothing for a resource that reported all through it, and a join on it drops that resource's rows. Join on the plain selector, or use a range of five minutes or more. `series`, `labels`, `label/__name__/values` and `metadata` do not list it.

Maple keeps a summary of the resources that report metrics and reads `target_info` from it. Hours from before an organization had that summary are read from every metric it reported in the range, whatever the matchers: over such hours keep the range short on a large organization, since a read that is too large fails with `timeout` or `execution`. A ClickHouse cluster you run yourself reads every hour that way until it has applied the schema update that adds the summary.

When a resource changes an attribute and keeps its `job` and `instance` (a deploy that bumps `service.version`), both label sets answer for the five minute lookback and the join reports duplicate series for that long. Resources that share a `job`, set no `service.instance.id` and differ in another attribute collide the same way: give each one an instance id.

To find a metric's name, open Grafana's **Metrics browser**, or list them all with `label/__name__/values`. The [metrics explorer](/docs/explore/metrics) shows the stored OpenTelemetry names and their types.

## Endpoints

All paths are under `/v2/metrics/prometheus/api/v1/` and follow Prometheus' parameters and response format. POST takes an `application/x-www-form-urlencoded` body, as Grafana sends it.

| Endpoint              | Methods   | Notes                                                                              |
| --------------------- | --------- | ---------------------------------------------------------------------------------- |
| `query`               | GET, POST | Instant query.                                                                     |
| `query_range`         | GET, POST | Range query.                                                                       |
| `series`              | GET, POST | Needs at least one `match[]`.                                                      |
| `labels`              | GET, POST |                                                                                    |
| `label/<name>/values` | GET       | `__name__` lists metric names.                                                     |
| `metadata`            | GET       | Type, help and unit from the metric catalog.                                       |
| `format_query`        | GET, POST | Pretty-prints a PromQL expression.                                                 |
| `query_exemplars`     | GET, POST | Exemplars of the series the query's selectors select. See [Exemplars](#exemplars). |
| `rules`               | GET       | Always an empty list: Maple evaluates no Prometheus rules.                         |
| `alerts`              | GET       | Always an empty list. Use [Maple alerts](/docs/alerting/alert-rules) instead.      |
| `status/buildinfo`    | GET       | Reports Prometheus 3.5.0, so Grafana enables the matching features.                |
| `status/config`       | GET       | An empty configuration.                                                            |
| `status/flags`        | GET       | No flags.                                                                          |

```bash
curl -H "Authorization: Bearer $MAPLE_API_KEY" \
  "https://api.maple.dev/v2/metrics/prometheus/api/v1/query" \
  --data-urlencode 'query=sum by (job) (rate(http_server_requests_total[5m]))'
```

## Limits

| Limit                                   | Value                                                                                                           |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Metric retention                        | 90 days unless changed under **Settings → Retention**. A `query_range` over a longer range is evaluated as asked; steps before the retention have no samples. |
| Points per series in `query_range`      | 11,000, as in Prometheus. Use a larger `step` for long ranges.                                                  |
| Series per query                        | 10,000                                                                                                          |
| Samples a query may load                | 5,000,000                                                                                                       |
| Samples in one response                 | 500,000                                                                                                         |
| How far back a query may read           | 400 days, counting range selectors, `offset`, `@` and subqueries                                                |
| Query length                            | 10,000 characters                                                                                               |
| Selectors per query, `match[]` per call | 20                                                                                                              |
| Metrics one selector may match          | 100                                                                                                             |
| Discovery window                        | The last 32 days of the requested range. Without `start` and `end`, the last hour (24 hours for `metadata`).    |
| Discovery results                       | 10,000 names, values or series per call                                                                         |
| Query time                              | 30 seconds in the metric store, or less with the `timeout` parameter                                            |

`labels`, `label/<name>/values` and `series` never fail on a long range: a dashboard set to the last 90 days fills its template variables from the most recent 32 days.

### Exemplars

`query_exemplars` returns the exemplars stored with the datapoints of the series a query's selectors select, in Prometheus' response shape. Each exemplar has the labels `trace_id` and, when recorded, `span_id`; in Grafana, set the data source's exemplar label name to `trace_id` to link them to traces.

- Only exemplars that name a trace are returned.
- A series returns at most 100 exemplars, spread over the range (the highest value of each slice of it), and a call at most 200 series.
- An exemplar belongs to a datapoint, so a histogram's exemplars are reported once, under the first of its names the query uses. Its `_bucket` series carry no `le`, and an `le` matcher does not narrow them.
- `offset` and `@` do not move the range, as in Prometheus.
- An exemplar is found through the datapoint that carries it, which is exported or scraped after the observation. A range reads the datapoints reported from its start to 5 minutes after its end. With an export or scrape interval above 5 minutes, the newest exemplars of a range can be missing: end the range later to include them. An exemplar timestamped later than its own datapoint is not found by a range that starts after that datapoint.

Exemplars reach Maple with OTLP metrics and from [scraped targets](/docs/integrations/prometheus) that expose OpenMetrics exemplars.

### Errors

Errors use Prometheus' envelope, `{"status":"error","errorType":"…","error":"…"}`:

| Status | `errorType`   | When                                                                                       |
| ------ | ------------- | ------------------------------------------------------------------------------------------ |
| 400    | `bad_data`    | The query does not parse, or a parameter is invalid.                                       |
| 422    | `execution`   | The query is valid but too large: too many series or samples, or more memory than allowed. |
| 503    | `timeout`     | The query ran past the `timeout` parameter or the 30 second limit.                         |
| 503    | `unavailable` | The metric store could not be reached. Retry.                                              |

For `execution` and `timeout`, narrow the selector with more label matchers, aggregate with `sum by (...)`, or use a larger `step`. Authentication and rate-limit errors (`401`, `403`, `429`) use the [v2 API error format](/docs/reference/api#errors) instead.

## Remote write

This API only reads. To push metrics from a Prometheus server, point its `remote_write` at the ingest gateway, not at this URL:

|            |                                                                                                                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| URL        | `https://ingest.maple.dev/v1/prometheus/write`, or your [region's](/docs/reference/regions) ingest host                                              |
| Auth       | An [ingest key](/docs/reference/authentication#ingest-keys) as a Bearer token, in `x-maple-ingest-key`, or as the basic-auth password (any username) |
| Payload    | Remote write 1.0: a snappy-compressed `prometheus.WriteRequest` protobuf. Remote write 2.0 gets `415`                                                |
| Stored as  | OTLP gauges and cumulative sums, typed from the request's metadata or, without it, from the name (`_total`, `_count`, `_sum` and `_bucket` are sums) |
| Not stored | Staleness markers, NaN and infinite values, exemplars and native histograms                                                                          |

Remote-written metrics are queried through this API like any other metric. [Prometheus remote write](/docs/integrations/prometheus#remote-write) has the full setup, and [Ingest API](/docs/reference/ingest) the status codes.

## Not supported

- Writing data through this API: `/api/v1/admin/*` is not served. Send metrics with [OpenTelemetry](/docs/getting-started/quickstart), [Prometheus scraping](/docs/integrations/prometheus) or [remote write](#remote-write) to the ingest gateway.
- Recording and alerting rules: `rules` and `alerts` are always empty.
- `info()`. Join on [`target_info`](#target_info) instead.
- `histogram_avg`, `histogram_count`, `histogram_sum`, `histogram_stddev` and `histogram_stdvar` return no series, because Maple serves classic histograms. Use the `_count` and `_sum` series, and `histogram_quantile` or `histogram_fraction` on the `_bucket` series.
- The `fill`, `fill_left` and `fill_right` modifiers, and arithmetic inside a duration such as `[5m * 2]`. Both return an error.
- `parse_query`, `targets`, `status/tsdb`, `status/runtimeinfo` and the other status endpoints, and `label/<name>/values` over POST (Prometheus serves it as GET only too).
