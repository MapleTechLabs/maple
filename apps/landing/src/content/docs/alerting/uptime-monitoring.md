---
title: "Uptime monitoring"
description: "Choose how to monitor availability in Maple: hosted uptime checks, heartbeats for cron jobs, alerts on traffic stopping or failing from your traces, or HTTP checks from your own OpenTelemetry Collector for private endpoints. Which one fits which failure, and how to set up the trace alerts and Collector checks."
group: "Alerting"
order: 5
---

Maple watches availability four ways. Each one catches failures the others miss, and most services use two of them.

| Monitor                                                               | What it does                                                                                                          | Use it for                                                           |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [Uptime checks](/docs/alerting/uptime-checks)                         | Maple sends an HTTP request, runs a multi-step API flow, opens a TCP connection or resolves a DNS name every 30 s to 1 h | Public sites, APIs, databases and DNS records, including idle ones   |
| [Heartbeat monitors](/docs/alerting/heartbeat-monitors)               | Your job pings a URL when it finishes; Maple alerts when a ping is late or reports a failure   | Cron jobs, nightly exports, queue workers                            |
| [Alerts on traces](#alert-on-real-traffic)                            | Alert rules on the requests your services already handle: traffic stops, errors rise, it slows | Services with steady traffic; failures only some users or routes hit |
| [Collector HTTP checks](#check-private-endpoints-from-your-collector) | Your OpenTelemetry Collector requests URLs and sends the results as metrics                    | Endpoints inside a private network that Maple cannot reach           |

A check tells you the endpoint answers from outside. Traces tell you what real users get, including a checkout that fails for one region or one route while the health endpoint stays green. A failed HTTP check from Maple opens as a trace too, so both end up in the same place.

## Choose a monitor

- **A public endpoint, even when it sits idle:** an [uptime check](/docs/alerting/uptime-checks). It runs whether or not users send traffic, can show on a [status page](/docs/alerting/status-pages), and warns 14 days before an HTTPS certificate expires. For a flow such as log in, then read an order, use a [multi-step check](/docs/alerting/uptime-checks#multi-step-checks).
- **A job that runs on a schedule:** a [heartbeat monitor](/docs/alerting/heartbeat-monitors). The failure there is that nothing happens, which no request from outside can see.
- **A service with steady traffic:** [alerts on traces](#alert-on-real-traffic). They see failures that only some users, routes or regions hit while the health endpoint stays green.
- **An endpoint inside a private network:** [Collector HTTP checks](#check-private-endpoints-from-your-collector). Maple's hosted checks only reach public addresses.
- **An availability target over weeks:** an [SLO](/docs/alerting/slos) on the service's requests, which pages on how fast the error budget burns.

Hosted checks and heartbeats live under **Alerts → Uptime** and have their own pages, which cover their settings and limits. This page covers alerts on traces and Collector checks.

> **Background.** [Uptime monitoring with checks and traces](/guides/uptime-monitoring) explains which failures a probe catches, which ones only traces see, and when to add one. This page is the setup.

## Prerequisites

- Traces arriving from the services you want to watch.
- At least one [notification destination](/docs/alerting/notification-destinations).
- For Collector checks: the [OpenTelemetry Collector Contrib](https://github.com/open-telemetry/opentelemetry-collector-releases/releases) distribution (`otelcol-contrib`) on a host outside the system it checks, and a private ingest key (`maple_sk_…`) from **Settings → Ingestion**.

## Alert on real traffic

1. Open **Alerts**, click **New rule** and pick the **Throughput drop** template.
2. Under **When**, pick the service in **Services**. The template sets **Minimum samples** to 0, so a window with no requests counts as zero and fires.
3. Set **Threshold** below the service's quietest five minutes on a normal day.
4. Pick a range above the chart to replay the rule. The shaded periods are where it would have held an incident open.
5. Attach a destination under **Notify** and click **Create rule**.

<figure class="shot">
  <img src="/screenshots/docs/uptime-monitoring-01-throughput-rule.webp" alt="The alert rule form with the Throughput signal selected, condition below 100, the checkout service in scope, and Evaluation timing opened to show a 5 minute window and Min samples 0." loading="lazy" />
  <figcaption>A Throughput drop rule scoped to one service, with Minimum samples at 0.</figcaption>
</figure>

<figure class="shot">
  <img src="/screenshots/docs/uptime-monitoring-02-throughput-preview.webp" alt="The rule preview chart over the last hour: throughput near 200 requests per window, a drop to zero for about 15 minutes, and a shaded band marked Would have fired 1 time, longest 25 minutes." loading="lazy" />
  <figcaption>The rule replayed over the last hour. Requests stopped for about 15 minutes.</figcaption>
</figure>

Add the **High error rate** template for failing requests and **Low Apdex score** for slow ones. [Alert rules](/docs/alerting/alert-rules) describes every field.

A throughput rule needs traffic to drop from. For a service that sits idle for hours, use an [uptime check](/docs/alerting/uptime-checks).

## Check private endpoints from your Collector

Maple's hosted checks only reach public addresses. For an endpoint inside a private network, run the checks from an OpenTelemetry Collector that can reach it. The Collector's `http_check` receiver requests a list of URLs on an interval and reports each result as metrics. Save this as `config.yaml`:

```yaml
receivers:
    http_check:
        collection_interval: 60s
        metrics:
            httpcheck.tls.cert_remaining:
                enabled: true
        targets:
            - method: GET
              endpoints:
                  - https://example.com
                  - https://api.example.com/health

processors:
    resource/uptime:
        attributes:
            - key: service.name
              value: uptime-checks
              action: upsert
    batch: {}

exporters:
    otlp_http/maple:
        endpoint: https://ingest.maple.dev
        compression: gzip
        headers:
            x-maple-ingest-key: ${env:MAPLE_INGEST_KEY}

service:
    pipelines:
        metrics/uptime:
            receivers: [http_check]
            processors: [resource/uptime, batch]
            exporters: [otlp_http/maple]
```

Start the Collector with your key in the environment:

```bash
MAPLE_INGEST_KEY=YOUR_INGEST_KEY otelcol-contrib --config config.yaml
```

Notes on the config:

- **Older Collector releases use the previous names:** `httpcheck` and `otlphttp`. Use those if your release rejects `http_check` or `otlp_http`.
- **`resource/uptime` sets `service.name`.** The checks appear in Maple under the service `uptime-checks`.
- **EU organizations** use `https://ingest.eu.maple.dev` as the endpoint.
- **Run the Collector outside the system it checks.** On the same machine as the service, it goes down with it.

### What the receiver reports

| Metric                         | Value                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `httpcheck.status`             | One data point per status class (`1xx` to `5xx`): 1 for the class the response matched, 0 for the rest. A failed connection reports 0 for every class. |
| `httpcheck.error`              | 1 when the request failed before a response arrived, with the reason in `error.message`.                                                               |
| `httpcheck.duration`           | Total request time in milliseconds.                                                                                                                    |
| `httpcheck.tls.cert_remaining` | Seconds until the certificate expires. Off unless enabled, as in the config above.                                                                     |

Every data point carries the checked address in `http.url`.

### Alert when an endpoint stops answering

1. Open **Metrics** and open `httpcheck.status`.
2. Set **Aggregate** to `max`, **Where** to `attr.http.status_class = "2xx"`, and **Group by** to `attr.http.url`. Keep the `attr.` prefix on the filter, or the filter is dropped when the chart becomes a rule.
3. Click **Create alert**.
4. Under **Alert when**, set the condition to **is below** and **Threshold** to `1`.
5. Under **How it is checked**, set **Window** to 2 and **Minimum samples** to 1. A two-minute window holds two data points per URL, so the default of 50 would skip every check.
6. Leave **Breaches to fire** at 2.
7. Attach a destination under **Notify** and click **Create rule**.

The rule reads: no check of this URL returned a 2xx in the last two minutes. It opens one incident per URL, about three minutes into an outage, and one failed check on its own does not fire it.

<figure class="shot">
  <img src="/screenshots/docs/uptime-monitoring-03-httpcheck-metric.webp" alt="The metric page for httpcheck.status with Aggregate max, the filter attr.http.status_class equals 2xx and Group by attr.http.url. The chart shows two URLs at 1, and one of them at 0 for five minutes." loading="lazy" />
  <figcaption>Step 2: the check charted per URL. One endpoint returned 503 for five checks while the other stayed up.</figcaption>
</figure>

<figure class="shot">
  <img src="/screenshots/docs/uptime-monitoring-04-httpcheck-rule.webp" alt="The Signal and threshold section of the alert rule form: a Metrics query on httpcheck.status filtered to the 2xx status class and grouped by attr.http.url, condition below 1, window 2 minutes, breaches to fire 2, Min samples 1." loading="lazy" />
  <figcaption>Steps 4 to 6: the condition, the window and Minimum samples.</figcaption>
</figure>

<figure class="shot">
  <img src="/screenshots/docs/uptime-monitoring-05-httpcheck-preview.webp" alt="The rule preview chart over the last 30 minutes, grouped by URL. One URL drops from 1 to 0 for about five minutes inside a shaded band marked Would have fired 1 time, longest 8 minutes." loading="lazy" />
  <figcaption>The rule replayed over the last 30 minutes. It would have fired once, for the endpoint that returned 503.</figcaption>
</figure>

### Alert when the checks stop arriving

A grouped rule skips a window with no data, so a stopped Collector would go unnoticed. Create a second rule on `httpcheck.status` with no group-by:

- **Aggregate** `count`, condition **is below**, **Threshold** `1`
- **Minimum samples** 1
- **Alert when there is no data** switched on

### Alert before a certificate expires

Hosted HTTPS checks warn 14 days before expiry on their own ([Certificate expiry](/docs/alerting/uptime-checks#certificate-expiry)). Use this rule for a private endpoint, or for a different warning window. Create a rule on `httpcheck.tls.cert_remaining`:

- **Aggregate** `min`, **Group by** `attr.http.url`
- Condition **is below**, **Threshold** `1209600` (14 days in seconds)
- **Minimum samples** 1

### Verify the Collector checks

Open **Metrics** and search for `httpcheck`. The metrics appear after the first check, emitted by the service `uptime-checks`. Open `httpcheck.status` and group by `attr.http.url` to see one series per target.

## Collector check limits

Limits of hosted checks are on the [uptime checks](/docs/alerting/uptime-checks#limits) page.

- One Collector probes from one place, through one DNS resolver. A network problem next to the Collector looks the same as an outage.
- Collector checks are metrics, not monitors: they do not appear under **Alerts → Uptime** or on a [status page](/docs/alerting/status-pages). Use [uptime checks](/docs/alerting/uptime-checks) for public endpoints.

## Troubleshooting

- **No `httpcheck` metrics appear.** Check the Collector's output for exporter errors. A `401` means the ingest key is wrong or was rotated.
- **The alert form warns "Unsupported metrics filter ignored".** The filter key is missing the `attr.` prefix. Use `attr.http.status_class`.
- **Every check of the rule is skipped.** The window holds fewer data points than **Minimum samples**. Set it to 1.
- **The rule fires on a single failed check.** **Aggregate** is `min`. With `max`, every check in the window has to fail.

## Next steps

- [Alert rules](/docs/alerting/alert-rules): every signal, field and template.
- [Incidents](/docs/alerting/incidents): what happens after a rule fires.
- [Metrics](/docs/explore/metrics): chart `httpcheck.duration` and the other check metrics.
- [Uptime checks](/docs/alerting/uptime-checks): hosted HTTP, TCP, DNS and multi-step checks.
- [Heartbeat monitors](/docs/alerting/heartbeat-monitors): cron jobs and workers.
- [Uptime monitoring with checks and traces](/guides/uptime-monitoring): the reasoning behind this setup.
