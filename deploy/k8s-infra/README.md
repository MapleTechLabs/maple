# Maple Kubernetes Infra Collector

This chart deploys Maple's Kubernetes infrastructure collector using the upstream OpenTelemetry Collector Contrib image. It uses a split collector architecture:

- a DaemonSet for node-local OTLP, host metrics, kubelet metrics, and optional pod logs
- a single-replica Deployment for cluster-wide metrics and optional Kubernetes events

All signals are exported with OTLP HTTP to Maple's ingest gateway. The collector does not write directly to Tinybird or ClickHouse; the ingest gateway remains responsible for ingest-key auth and authoritative `maple_org_id` enrichment.

For wiring the service map's Infrastructure tab to your workloads, see [docs/service-map-infrastructure.md](../../docs/service-map-infrastructure.md).

## Install

The chart defaults to Maple's hosted ingest gateway (`https://ingest.maple.dev`). Self-hosted users override `maple.ingest.endpoint`.

The chart is published to GHCR. The easiest install path is:

```bash
curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/k8s-infra/install.sh | \
  MAPLE_INGEST_KEY=YOUR_MAPLE_INGEST_KEY \
  MAPLE_CLUSTER_NAME=production \
  bash
```

The script prints the active `kubectl` context before installing and requires confirmation unless `MAPLE_INSTALL_YES=1` is set.

Direct Helm install from the OCI chart:

```bash
helm upgrade --install maple-k8s-infra \
  oci://ghcr.io/mapletechlabs/charts/maple-k8s-infra \
  --namespace maple \
  --create-namespace \
  --set-string maple.ingestKey.value=YOUR_MAPLE_INGEST_KEY \
  --set-string global.clusterName=production
```

Local install from this repository:

```bash
helm upgrade --install maple-k8s-infra ./deploy/k8s-infra \
  --namespace maple \
  --create-namespace \
  --set maple.ingestKey.value=YOUR_MAPLE_INGEST_KEY \
  --set global.clusterName=production
```

For production installs, prefer an existing secret:

```bash
kubectl create secret generic maple-ingest-key \
  --namespace maple \
  --from-literal=ingest-key=YOUR_MAPLE_INGEST_KEY

helm upgrade --install maple-k8s-infra ./deploy/k8s-infra \
  --namespace maple \
  --set maple.ingestKey.existingSecret.name=maple-ingest-key \
  --set maple.ingestKey.existingSecret.key=ingest-key \
  --set global.clusterName=production
```

For a self-hosted Maple deployment, add `--set maple.ingest.endpoint=https://your-ingest.example.com` to any of the commands above.

## Defaults

- Host metrics (including swap/paging), kubelet metrics, cluster metrics, and OTLP receiving are enabled.
- Pod logs, Kubernetes events, Fargate metrics, GKE Autopilot mode, NVIDIA GPU/DCGM metrics, and collector self-telemetry are disabled by default to keep ingestion volume and RBAC least-privilege predictable. Each is one flag (see [Optional signals](#optional-signals)). From chart `0.7.1`, the install notes print whether pod logs, Kubernetes events and collector self-telemetry are on.
- `/var/log` and `/var/lib/docker/containers` `hostPath` volumes are mounted on the DaemonSet **only** when `presets.podLogs.enabled=true` (and `presets.gkeAutopilot.enabled=false`).
- `otlphttp/maple` enables `retry_on_failure` (exponential backoff up to 5m) and an in-memory `sending_queue` (`queue_size: 10000`) to buffer transient ingest outages.
- The cluster collector runs one replica by default to avoid duplicate cluster-wide metrics.
- The DaemonSet exposes host ports `4317` and `4318` by default for node-local application OTLP.

## Optional signals

| Signal | Flag | What it costs |
| ------ | ---- | ------------- |
| Pod logs | `--set presets.podLogs.enabled=true` | Usually the largest source of ingest volume. Mounts `/var/log` on each node. |
| Kubernetes events | `--set presets.k8sEvents.enabled=true` | Low volume. Adds a cluster-wide read of `events.k8s.io` to the cluster collector's ClusterRole. |
| Collector self-telemetry | `--set presets.collectorSelfTelemetry.enabled=true` | Low volume: one small set of `otelcol_*` series per collector pod. No extra RBAC. |

Pod logs stay off on GKE Autopilot even when the flag is set, because Autopilot forbids the `/var/log` mount.

## Useful Overrides

```yaml
global:
    clusterName: production
    deploymentEnvironment: prod

maple:
    ingest:
        endpoint: https://ingest.example.com
    ingestKey:
        existingSecret:
            name: maple-ingest-key
            key: ingest-key

presets:
    podLogs:
        enabled: true
    k8sEvents:
        enabled: true
    otlpReceiver:
        grpc:
            hostPort: null
        http:
            hostPort: null
```

## EKS Fargate

EKS Fargate pods can't host the DaemonSet (each Fargate pod is its own micro-VM with no shared host) and their kubelets aren't reachable on `:10250`. To collect per-pod CPU and memory for Fargate-launched pods, the cluster collector scrapes `/metrics/cadvisor` on each Fargate-typed node via the API server proxy and reshapes the cAdvisor output into the `kubeletstats` convention (`k8s.pod.cpu.usage`, `k8s.pod.memory.usage`) so the Pods/Workloads views light up the same way as for EC2-launched pods.

Enable it with:

```bash
helm upgrade --install maple-k8s-infra ./deploy/k8s-infra \
  --namespace maple --create-namespace \
  --set maple.ingest.endpoint=https://ingest.example.com \
  --set maple.ingestKey.value=YOUR_MAPLE_INGEST_KEY \
  --set global.clusterName=production \
  --set presets.fargateMetrics.enabled=true
```

What it collects: per-pod CPU usage (cores) and memory working-set bytes for every Fargate-launched pod, tagged with `eks.amazonaws.com/compute-type=fargate` in the resource attributes.

What it does **not** collect: host metrics (there is no host on Fargate), CPU/memory limit utilization, network I/O. The first two require the kubeletstats receiver, which Fargate doesn't expose; network I/O is left out of v1 because cAdvisor reports it as a counter that we'd need to rate-convert.

The preset adds `nodes` + `nodes/proxy` permissions to the cluster collector's ClusterRole so the prometheus receiver can discover Fargate nodes and scrape them via the API server proxy — and, because every rule group in that ClusterRole is gated on the receiver (or processor) that needs it, a Fargate-only install gets *only* those two rules plus the `k8sattributes` reads. Turning on `presets.clusterMetrics` or `presets.k8sEvents` is what adds the broader workload/event reads. EC2-launched pods are filtered out of the Fargate scrape (relabel keeps only nodes labeled `eks.amazonaws.com/compute-type=fargate`), so there is no double-counting with the DaemonSet.

## GKE Autopilot

GKE Autopilot rejects workloads that bind `hostPort` or mount host paths such as `/` or `/var/log`. Enabling `presets.gkeAutopilot.enabled=true` automatically disables `hostMetrics`, `podLogs`, `hostPath` mounts, and `hostPort` bindings so the DaemonSet passes Autopilot admission while still collecting kubelet metrics, cluster metrics, and in-cluster OTLP over the Service:

```bash
helm upgrade --install maple-k8s-infra ./deploy/k8s-infra \
  --namespace maple --create-namespace \
  --set maple.ingestKey.value=YOUR_MAPLE_INGEST_KEY \
  --set global.clusterName=production \
  --set global.cloud=gcp \
  --set presets.gkeAutopilot.enabled=true
```

## NVIDIA GPU Nodes (DCGM Exporter)

If your cluster runs NVIDIA GPU Operator / `dcgm-exporter`, enable `presets.gpuMetrics.enabled=true` to:

1. Add an `nvidia.com/gpu:NoSchedule` toleration to the agent DaemonSet so GPU nodes get full host/kubelet/OTLP coverage.
2. Scrape `dcgm-exporter` pods (default port `9400`) from the cluster collector for `DCGM_FI_DEV_GPU_UTIL`, `DCGM_FI_DEV_MEM_COPY_UTIL`, `DCGM_FI_DEV_FB_USED`, `DCGM_FI_DEV_FB_FREE`, `DCGM_FI_DEV_GPU_TEMP`, `DCGM_FI_DEV_POWER_USAGE`, `DCGM_FI_DEV_SM_CLOCK`, and `DCGM_FI_DEV_XID_ERRORS`.

```bash
helm upgrade --install maple-k8s-infra ./deploy/k8s-infra \
  --namespace maple --create-namespace \
  --set maple.ingestKey.value=YOUR_MAPLE_INGEST_KEY \
  --set global.clusterName=gpu-prod \
  --set presets.gpuMetrics.enabled=true
```

## Collector Self-Telemetry

Enable `presets.collectorSelfTelemetry.enabled=true` to export the collectors' own internal metrics (`otelcol_receiver_accepted_*`, `otelcol_exporter_send_failed_*`, `otelcol_exporter_queue_size`, `otelcol_processor_refused_*`) periodically to Maple over OTLP HTTP (`presets.collectorSelfTelemetry.intervalMs`, default `60000`).

## Validate

```bash
helm lint deploy/k8s-infra
helm template maple-k8s-infra deploy/k8s-infra --set maple.ingestKey.value=test >/tmp/maple-k8s-infra.yaml
```

## Publish

The GitHub Actions workflow `.github/workflows/publish-k8s-infra-chart.yml` publishes the chart to GHCR. Run it manually, or push a tag like:

```bash
git tag k8s-infra-v0.5.0
git push origin k8s-infra-v0.5.0
```

Manual publish from a machine with Helm:

```bash
HELM_REGISTRY_USERNAME=YOUR_GITHUB_USER \
HELM_REGISTRY_PASSWORD=YOUR_GITHUB_TOKEN \
./scripts/publish-k8s-infra-chart.sh
```
