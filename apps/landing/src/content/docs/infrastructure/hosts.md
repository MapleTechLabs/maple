---
title: "Host metrics monitoring (OpenTelemetry)"
description: "Collect host CPU, memory, disk, network, and load metrics with the OpenTelemetry Collector host_metrics receiver and view them in Maple."
group: "Infrastructure"
order: 1
navLabel: "Hosts"
---

The **Hosts** page (**Infrastructure → Hosts**) lists every machine that sends OpenTelemetry host metrics to Maple, with its CPU, memory, disk and load. Each host has a detail page with charts over time and its platform metadata.

Hosts come from the OpenTelemetry `host_metrics` receiver. There are two ways to run it:

- **Kubernetes.** The `maple-k8s-infra` Helm chart runs it on every node. Follow [Kubernetes infrastructure](/docs/infrastructure/kubernetes) and your nodes appear here with no extra setup.
- **Any other Linux, macOS or Windows host.** Run the OpenTelemetry Collector with the `host_metrics` receiver, as below.

The [Docker agent](/docs/infrastructure/docker) collects per-container metrics, not host metrics. Its containers appear under **Infrastructure → Containers**.

## Prerequisites

- The [OpenTelemetry Collector Contrib](https://github.com/open-telemetry/opentelemetry-collector-releases/releases) distribution (`otelcol-contrib`) v0.153.0 or later on the host (older releases need the previous component names, see the notes below). It includes the `host_metrics` receiver and the `resource_detection` processor.
- A private ingest key (`maple_sk_…`) from **Settings → Ingestion**.

## Configure the Collector

Save this as `config.yaml`:

```yaml
receivers:
    host_metrics:
        collection_interval: 30s
        scrapers:
            cpu:
                metrics:
                    system.cpu.utilization:
                        enabled: true
            load: {}
            memory:
                metrics:
                    system.memory.utilization:
                        enabled: true
            filesystem:
                metrics:
                    system.filesystem.utilization:
                        enabled: true
            network: {}

processors:
    resource_detection:
        detectors: [env, system]
    batch: {}

exporters:
    otlp_http/maple:
        endpoint: https://ingest.maple.dev
        compression: gzip
        headers:
            Authorization: Bearer ${env:MAPLE_INGEST_KEY}

service:
    pipelines:
        metrics:
            receivers: [host_metrics]
            processors: [resource_detection, batch]
            exporters: [otlp_http/maple]
```

Then start the Collector with your key in the environment:

```bash
MAPLE_INGEST_KEY=YOUR_INGEST_KEY otelcol-contrib --config config.yaml
```

Notes on the config:

- **The three `*.utilization` metrics must be enabled.** The `host_metrics` receiver leaves them off by default. The Hosts page reads them for CPU and memory, and the Host Metrics dashboard template reads them for filesystems. DSK on the Hosts page reads `system.filesystem.usage`, which is on by default, and the filesystem utilization metric when it is there.
- **`resource_detection` sets `host.name`.** Maple keys each host on `host.name`. The `system` detector also sets `os.type` and `host.arch`, which the detail page shows. Add a cloud detector (`ec2`, `gcp` or `azure`) to fill in `cloud.provider` and `cloud.region`.
- **EU organizations** use `https://ingest.eu.maple.dev` as the endpoint.
- **The component names need a recent Collector.** `otelcol-contrib` v0.153.0 or later accepts `host_metrics`, `resource_detection` and `otlp_http` (`otlp_http` arrived in v0.144.0, `host_metrics` in v0.151.0, `resource_detection` in v0.153.0). On an older release, use the previous names: `hostmetrics`, `resourcedetection` and `otlphttp`. Newer releases still accept those as deprecated aliases.

If you already run a Collector on the host for application telemetry, add the `host_metrics` receiver and a `metrics` pipeline to it instead of running a second one.

## Receive telemetry from apps on the host

The same Collector can take OTLP from apps on the host and forward it, so the apps need no ingest key. Add an `otlp` receiver and a pipeline per signal to the config above:

```yaml
receivers:
    otlp:
        protocols:
            grpc:
                endpoint: localhost:4317
            http:
                endpoint: localhost:4318

service:
    pipelines:
        traces:
            receivers: [otlp]
            processors: [resource_detection, batch]
            exporters: [otlp_http/maple]
        logs:
            receivers: [otlp]
            processors: [resource_detection, batch]
            exporters: [otlp_http/maple]
        metrics:
            receivers: [host_metrics, otlp]
            processors: [resource_detection, batch]
            exporters: [otlp_http/maple]
```

Point each app at `http://127.0.0.1:4318` (`OTEL_EXPORTER_OTLP_ENDPOINT`) and set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`. An app whose exporter speaks gRPC uses `http://127.0.0.1:4317` instead. The receiver listens on IPv4 loopback only. OTLP has no authentication, so do not bind it to a public address.

The host agent installer in [`deploy/host-agent`](https://github.com/MapleTechLabs/maple/tree/main/deploy/host-agent) writes this setup for you, with host log files and per-process metrics as two pipelines you can uncomment. Both add ingest volume, so they are off until you turn them on.

## What the Hosts page shows

| Metric                        | Where it appears                                                    |
| ----------------------------- | ------------------------------------------------------------------- |
| `system.cpu.utilization`      | CPU in **Usage**, the fleet band, CPU chart                         |
| `system.memory.utilization`   | MEM in **Usage**, the fleet band, Memory chart                      |
| `system.filesystem.usage`     | DSK in **Usage**, the fleet band, Filesystem chart (per mountpoint) |
| `system.cpu.load_average.15m` | **Load 15m** column and chart                                       |
| `system.network.io`           | Network chart (bytes per second in and out, without loopback)       |

The list shows each host's **Usage** (CPU, MEM and DSK), **Load 15m** and **Last seen**. DSK is the fullest mount's latest reading, as `df` shows it: used / (used + free). Search by name with **Search hosts…**.

The band above the list splits the fleet by each host's busiest of CPU, memory and disk, and filters the list:

| Filter                | Meaning                             |
| --------------------- | ----------------------------------- |
| **Saturated**         | CPU, memory or disk at 90% or more. |
| **Elevated**          | CPU, memory or disk at 60% or more. |
| **Stopped reporting** | No report for more than 5 minutes.  |

Click a host to open its detail page: **CPU**, **Memory**, **Filesystem**, **Network** and **Load 15m** charts, and the host's `host.name`, `os.type`, `host.arch`, `cloud.provider`, `cloud.region`, and first and last seen times.

## Verify

1. Start the Collector and open **Infrastructure → Hosts**.
2. The host appears within about a minute. CPU and memory fill in **Usage** on the first report.
3. Open the host. Its charts need a few reports to draw a line.

## Troubleshooting

- **The host does not appear.** Check the Collector's output for exporter errors. A `401` means the ingest key is wrong or was rotated. Confirm `resource_detection` (`resourcedetection` on older Collectors) is in the pipeline: without `host.name`, Maple cannot list the host.
- **The host appears but CPU or memory read 0.** The matching `*.utilization` metric is not enabled in the receiver config.
- **The host is under Stopped reporting.** The Collector stopped or cannot reach Maple. The host leaves that filter on its next report.
- **Two rows for one machine.** `host.name` changed, for example after a hostname change or a container restart. Each distinct `host.name` is its own host.

## Next steps

- [Kubernetes infrastructure](/docs/infrastructure/kubernetes): nodes, pods and workloads.
- [Docker infrastructure](/docs/infrastructure/docker): per-container metrics and logs.
- [Metrics](/docs/explore/metrics): query any metric, including the `system.*` metrics above.
