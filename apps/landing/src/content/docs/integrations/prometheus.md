---
title: "Prometheus scraping and remote write"
description: "Ingest Prometheus metrics into Maple by scraping /metrics endpoints on a schedule or pushing via Prometheus remote_write over OTLP."
group: "Integrations"
order: 1
icon: "prometheus"
navLabel: "Prometheus"
---

Maple can scrape any endpoint that serves the Prometheus or OpenMetrics text format, or accept pushed metrics over [Prometheus `remote_write`](#remote-write). Scraped and pushed samples are converted to OpenTelemetry metrics and appear in the [metrics explorer](/docs/explore/metrics), dashboards, and alert rules, and each scrape target keeps a history of its scrapes.

> Looking to query metrics *out* of Maple with PromQL or Grafana? See [Prometheus API and Grafana](/docs/reference/prometheus).

## Prerequisites

- An endpoint reachable from the public internet that serves `/metrics` in the Prometheus exposition format.

## Add a scrape target

In Maple, open **Sources**, click **Connect source** and pick **Prometheus**. The Connect step asks for the URL and authentication, and Maple checks the endpoint as soon as you save. The Choose data step sets the name, service and interval. The fields are:

| Field                     | Notes                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Name                      | Display name. Used as the service name when **Service name** is empty.                                                              |
| Service name              | Optional. Sets `service.name` on the resource and the `job` attribute on every data point.                                          |
| Endpoint URL              | Full endpoint URL, for example `https://myapp.com:9090/metrics`. Loopback, private-range and cloud-metadata addresses are rejected. |
| Scrape interval (seconds) | 5 to 300. Default 15.                                                                                                               |
| Authentication            | **None**, **Bearer token** (sent as `Authorization: Bearer …`) or **Basic auth** (**Username** and **Password**).                   |

Credentials are encrypted at rest. The scraper receives the decrypted auth header from Maple's API for each run and sends it directly to your endpoint. Requests carry the user agent `maple-prometheus-scraper`.

Each request times out after the scrape interval minus one second, capped at 60 seconds.

You can also manage targets through the [REST API](/docs/reference/api) under `/v2/scrape_targets`, with endpoints to create, update, delete and probe targets and to list their checks. The API accepts one extra field, `labels_json`: a JSON object of labels added to every sample (for example `{"cluster": "prod"}`). The keys `job` and `instance`, and any key starting with `maple_` or `__`, are reserved and rejected.

## How the data looks

- Metric names are kept as they appear in the exposition.
- Counters become cumulative monotonic sums. Gauges and untyped metrics become gauges. Histograms become OTLP histograms with the original bucket bounds.
- Summaries become three series: `<name>_sum` as a cumulative sum, `<name>_count` as a cumulative monotonic sum, and the quantiles as a gauge named `<name>` with a `quantile` attribute. Summary samples that are not finite numbers (such as a `NaN` quantile with no observations yet) are dropped.
- Every data point carries `job` (the service name) and `instance` (the host of the target URL), plus the target's labels and the sample's own labels.

## Remote write

A Prometheus server you already run can push to Maple instead of being scraped, which also covers targets Maple cannot reach. Add Maple as a `remote_write` endpoint with a private [ingest key](/docs/reference/authentication#ingest-keys) or a source's token as the credential. A public key (`maple_pk_…`) is refused:

```yaml
remote_write:
    - url: https://ingest.maple.dev/v1/prometheus/write
      authorization:
          credentials: maple_sk_…
      queue_config:
          retry_on_http_429: true
```

Use the ingest host of your organization's [region](/docs/reference/regions). To keep the key out of the config file, use `credentials_file` instead of `credentials`. Basic auth works too: put the key in `basic_auth.password` (or `password_file`), with any username. `retry_on_http_429` makes Prometheus retry a batch Maple rate limits instead of dropping it.

- Maple accepts remote write 1.0, the Prometheus default. A sender configured for remote write 2.0 gets `415`.
- Remote write 1.0 does not send a metric's type with its samples. Maple finds the type in one of two ways:
    - When a request also carries metadata for the metric, Maple uses the type in the metadata: a counter becomes a cumulative monotonic sum, a gauge a gauge, and a summary's `_sum` a sum that may decrease.
    - Otherwise Maple reads the type from the name: a series ending in `_total`, `_count`, `_sum` or `_bucket` becomes a cumulative monotonic sum, and everything else a gauge. This is the usual case, because Prometheus sends metadata in requests of its own.
- A remote write counts toward your metrics usage as the metric data points it is stored as, the same as those points sent over OTLP. Each stored point carries its series' labels, so usage follows the samples and their labels, not the size of the compressed request.
- Classic histograms keep their `_bucket`, `_count` and `_sum` series, with `le` as an attribute. They are not merged into OTLP histograms.
- `job` sets `service.name` and `instance` sets `service.instance.id` on the resource. Both stay on every data point with the series' other labels, as they do for scraped metrics.
- Staleness markers, samples that are not finite numbers, exemplars and native histograms are not stored.

## Verify

1. On the target's source page, click **Sync now**. Maple runs an immediate scrape and reports success or the exact failure: HTTP status, timeout, TLS or connection error.
2. Wait one scrape interval. The status badge changes from **No checks** to **Up**, and the row shows **Last scrape** with a relative time.
3. Open the target to see its check history. Each run lists **Time**, **State**, **Duration** and **Samples**.
4. Search for one of your metric names in the [metrics explorer](/docs/explore/metrics).

## Troubleshooting

- **Status is Down.** Open the target. The error message and a **How to fix** hint explain the failure. A failed scrape never advances the last successful scrape time, so the data gap stays visible next to the error.
- **The URL is rejected.** The endpoint resolves to a loopback, private or metadata address. Expose it through an authenticated public endpoint, or use remote write or a collector (see the last item in this list).
- **401 or 403.** Check the authentication type and credentials. Basic auth sends the username and password exactly as entered.
- **The endpoint is only reachable inside your network.** Push with [remote write](#remote-write) from a Prometheus server inside the network, or run an OpenTelemetry Collector there with a `prometheus` receiver and an OTLP exporter pointed at Maple's [ingest endpoint](/docs/reference/ingest).

## Next steps

- [Prometheus API and Grafana](/docs/reference/prometheus): query these metrics back with PromQL, from Grafana or any Prometheus client.
- [WarpStream](/docs/integrations/warpstream): scrape WarpStream Agents or the hosted Prometheus endpoint.
- [PlanetScale](/docs/integrations/planetscale): branch metrics discovered automatically.
- [Alert rules](/docs/alerting/alert-rules): alert on a scraped metric.
