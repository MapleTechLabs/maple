---
title: "Collector recipes for Zipkin, Jaeger, Loki, StatsD, syslog, Fluent and Datadog"
description: "Send Zipkin, Jaeger, Loki push, StatsD, syslog, Fluent Forward and Datadog data to Maple through an OpenTelemetry Collector that converts each protocol to OTLP."
group: "Reference"
order: 3.5
navLabel: "Collector recipes"
---

Maple's ingest gateway takes [OTLP](/docs/reference/ingest) and Prometheus remote write. It has no native intake for Zipkin, Jaeger, Loki, StatsD, syslog, Fluent Forward or Datadog. To send one of those, run an OpenTelemetry Collector next to the sender: it receives the protocol, converts it to OTLP and forwards it to Maple.

Each recipe below is a receiver and a pipeline that you add to one shared base config.

## Prerequisites

- The [OpenTelemetry Collector Contrib](https://github.com/open-telemetry/opentelemetry-collector-releases/releases) distribution (`otelcol-contrib`), v0.153.0 or later, the oldest release these configs were tested on. The core distribution lacks most of these receivers. Older releases name some components differently, see [Older Collectors](#older-collectors).
- An ingest key from **Settings → Ingestion**, or a [source token](/docs/reference/authentication#source-tokens).

## Base config

Save this as `base.yaml`. It holds the exporter every recipe sends through:

```yaml
processors:
    memory_limiter:
        check_interval: 1s
        limit_mib: 512
        spike_limit_mib: 128

exporters:
    otlp_http/maple:
        endpoint: https://ingest.maple.dev
        compression: gzip
        headers:
            x-maple-ingest-key: ${env:MAPLE_INGEST_KEY}
        sending_queue:
            batch: {}
```

EU organizations use `https://ingest.eu.maple.dev`. The key is read from the Collector's environment, so the file holds no secret.

Save a recipe as its own file and start the Collector with both. The Collector merges the files:

```bash
MAPLE_INGEST_KEY=YOUR_INGEST_KEY otelcol-contrib --config base.yaml --config zipkin.yaml
```

To run several recipes in one Collector, pass each file with its own `--config`.

Every recipe listens on `localhost`, so only senders on the same machine can reach it. None of these protocols authenticates the sender as configured here. To accept data from other machines, change `localhost` to the address to listen on, and restrict the port with a firewall or a private network: anyone who can reach it can send data into your organization.

## Zipkin

`zipkin.yaml` receives Zipkin v1 and v2 spans over HTTP:

```yaml
receivers:
    zipkin:
        endpoint: localhost:9411

service:
    pipelines:
        traces/zipkin:
            receivers: [zipkin]
            processors: [memory_limiter]
            exporters: [otlp_http/maple]
```

Point the Zipkin reporter at `http://localhost:9411/api/v2/spans`.

## Jaeger

`jaeger.yaml` receives spans from Jaeger clients and agents. The receiver serves only the protocols you list:

```yaml
receivers:
    jaeger:
        protocols:
            grpc:
                endpoint: localhost:14250
            thrift_http:
                endpoint: localhost:14268
            thrift_compact:
                endpoint: localhost:6831

service:
    pipelines:
        traces/jaeger:
            receivers: [jaeger]
            processors: [memory_limiter]
            exporters: [otlp_http/maple]
```

A client that reports over HTTP uses `http://localhost:14268/api/traces`. A client that reports over UDP uses `127.0.0.1:6831`. A Jaeger agent forwards to `localhost:14250`.

## Loki push

`loki.yaml` accepts the Loki push API, so Promtail and other Loki clients can send logs to it. The receiver is alpha upstream:

```yaml
receivers:
    loki:
        protocols:
            http:
                endpoint: localhost:3500
        use_incoming_timestamp: true

service:
    pipelines:
        logs/loki:
            receivers: [loki]
            processors: [memory_limiter]
            exporters: [otlp_http/maple]
```

In Promtail, set the client URL to `http://localhost:3500/loki/api/v1/push`. `use_incoming_timestamp` keeps each entry's own time. Without it, entries get the time the Collector received them. Stream labels become log attributes.

## StatsD

`statsd.yaml` listens for StatsD over UDP, aggregates what arrives and sends it once per interval:

```yaml
receivers:
    statsd:
        endpoint: localhost:8125
        aggregation_interval: 60s
        is_monotonic_counter: true
        timer_histogram_mapping:
            - statsd_type: timing
              observer_type: histogram
            - statsd_type: histogram
              observer_type: histogram

service:
    pipelines:
        metrics/statsd:
            receivers: [statsd]
            processors: [memory_limiter]
            exporters: [otlp_http/maple]
```

Point the StatsD client at `127.0.0.1:8125`. With `localhost` the receiver binds the IPv4 loopback address, and a UDP client that resolves `localhost` to `::1` loses its packets without an error. Three settings matter:

- `is_monotonic_counter: true` sends counters as counters. With the default, Maple reads each interval's count as a level, not an increase.
- `timer_histogram_mapping` turns timers and histograms into histograms, so percentiles work. The default sends each timing as a separate gauge point.
- DogStatsD tags of the form `key:value` become attributes. Add `enable_simple_tags: true` if you send tags with no value.

## Syslog

`syslog.yaml` receives RFC 5424 syslog over TCP:

```yaml
receivers:
    syslog:
        tcp:
            listen_address: localhost:5514
        protocol: rfc5424

service:
    pipelines:
        logs/syslog:
            receivers: [syslog]
            processors: [memory_limiter]
            exporters: [otlp_http/maple]
```

For the older BSD format, set `protocol: rfc3164`, and `location` to the sender's time zone, since that format carries none. For UDP, replace `tcp` with `udp`. Port `5514` needs no root; the standard port `514` does.

The log body is the line as received. The parsed fields, such as `hostname`, `appname` and `message`, become attributes.

To forward from rsyslog, add this to its config:

```
*.* action(type="omfwd" target="127.0.0.1" port="5514" protocol="tcp" template="RSYSLOG_SyslogProtocol23Format")
```

## Fluent Forward

`fluent.yaml` accepts the Fluent Forward protocol that Fluentd, Fluent Bit and Docker's `fluentd` log driver speak:

```yaml
receivers:
    fluent_forward:
        endpoint: localhost:8006

service:
    pipelines:
        logs/fluent:
            receivers: [fluent_forward]
            processors: [memory_limiter]
            exporters: [otlp_http/maple]
```

The receiver does not support TLS or the protocol's handshake, so turn both off in the sender. In Fluent Bit:

```
[OUTPUT]
    Name   forward
    Match  *
    Host   127.0.0.1
    Port   8006
    Retain_Metadata_In_Forward_Mode  Off
```

Fluent Bit attaches metadata to each event's timestamp by default, and the receiver rejects that form, so the last line is required. If your Fluent Bit version does not know the option, `Time_as_Integer On` also works, with timestamps rounded to the second.

The event's `message` or `log` field becomes the log body, its tag the `fluent.tag` attribute, and its other fields attributes.

## Datadog

`datadog.yaml` accepts traces from Datadog tracing libraries, in place of the Datadog Agent. The receiver is alpha upstream, so test it with your own services before you rely on it:

```yaml
receivers:
    datadog:
        endpoint: localhost:8126
        read_timeout: 60s

service:
    pipelines:
        traces/datadog:
            receivers: [datadog]
            processors: [memory_limiter]
            exporters: [otlp_http/maple]
```

A Datadog tracing library sends to `localhost:8126` by default; `DD_TRACE_AGENT_URL=http://localhost:8126` sets it explicitly. Stop the Datadog Agent on that machine first, or give the receiver another port, since the Agent listens on `8126` too.

The receiver also has metrics and logs endpoints for data forwarded by a Datadog Agent, which upstream marks as in development. This recipe does not use them. Metrics that an app sends as DogStatsD go through the [StatsD](#statsd) recipe.

## Older Collectors

Some components had other names in earlier releases: `otlphttp` for `otlp_http` and `fluentforward` for `fluent_forward`. If an older Collector reports an unknown component type, use the earlier name. Newer releases still accept the earlier names as deprecated aliases. The recipes were tested on v0.153.0 and v0.167.0 only.

## Verify

1. Start the Collector and send some data from the sender.
2. Traces appear under **Traces**, logs under **Logs** and metrics under **Metrics** within about a minute.
3. If nothing arrives, read the Collector's output. A `401` from the exporter means the ingest key is wrong. A bind error means another process holds the port.

## Related

- [Ingest API](/docs/reference/ingest): limits, status codes and the OTLP endpoints these recipes export to.
- [Prometheus](/docs/integrations/prometheus): remote write and scraping, which need no Collector.
- [Ingest rules](/docs/ingestion/ingest-rules): drop or sample what a recipe sends before it is stored.
