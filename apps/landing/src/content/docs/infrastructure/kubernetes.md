---
title: "Kubernetes infrastructure monitoring"
description: "Deploy Maple's Kubernetes OpenTelemetry collector via Helm, Terraform, or Alchemy for node, pod, and cluster metrics plus service map links."
group: "Infrastructure"
order: 2
navLabel: "Kubernetes"
---

The `maple-k8s-infra` Helm chart collects host, kubelet and cluster metrics from your Kubernetes cluster over OpenTelemetry and sends them to Maple. Once it runs, the **Infrastructure** pages list your nodes, pods and workloads, and each service on the service map gains a pod-count badge and an Infrastructure tab.

If you run plain Docker hosts instead of, or alongside, Kubernetes, see [Docker infrastructure](/docs/infrastructure/docker). A single-container agent covers per-container metrics and logs. For hosts outside Kubernetes, see [Hosts](/docs/infrastructure/hosts).

The chart uses a split-collector architecture:

- a **DaemonSet** for node-local OTLP, host metrics, kubelet/pod metrics, and optional pod logs
- a single-replica **Deployment** for cluster-wide metrics and optional Kubernetes events

All signals are exported over OTLP HTTP to Maple's ingest gateway, which authenticates the ingest key.

## Prerequisites

- `kubectl` and `helm` (v3.8+, for OCI registry support) pointed at the target cluster
- Cluster-admin (the chart installs RBAC and, by default, the OpenTelemetry Operator)
- A **private ingest key**. Copy it from **Settings → Ingestion**.

## Install

The install script creates the namespace and the ingest-key Secret and runs Helm for you. It prints your active `kubectl` context before it installs. When piped from `curl`, the script cannot read an answer to its confirmation prompt, so the command sets `MAPLE_INSTALL_YES=1`. Check that `kubectl config current-context` points at the right cluster first:

```bash
curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/k8s-infra/install.sh | \
  MAPLE_INGEST_KEY=YOUR_INGEST_KEY \
  MAPLE_CLUSTER_NAME=production \
  MAPLE_INSTALL_YES=1 \
  bash
```

To answer the prompt yourself, download the script and run it as a file:

```bash
curl -fsSLO https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/k8s-infra/install.sh
MAPLE_INGEST_KEY=YOUR_INGEST_KEY MAPLE_CLUSTER_NAME=production bash install.sh
```

To use Helm directly, install the published OCI chart:

```bash
helm upgrade --install maple-k8s-infra \
  oci://ghcr.io/mapletechlabs/charts/maple-k8s-infra \
  --namespace maple --create-namespace \
  --set-string maple.ingestKey.value=YOUR_INGEST_KEY \
  --set-string global.clusterName=production
```

For production, keep the key out of your Helm values and reference an existing Secret instead:

```bash
kubectl create namespace maple
kubectl -n maple create secret generic maple-ingest-key \
  --from-literal=ingest-key=YOUR_INGEST_KEY

helm upgrade --install maple-k8s-infra \
  oci://ghcr.io/mapletechlabs/charts/maple-k8s-infra \
  --namespace maple \
  --set maple.ingestKey.existingSecret.name=maple-ingest-key \
  --set maple.ingestKey.existingSecret.key=ingest-key \
  --set-string global.clusterName=production
```

Confirm the rollout:

```bash
kubectl -n maple rollout status daemonset/maple-k8s-infra-agent
kubectl -n maple rollout status deployment/maple-k8s-infra-cluster
```

### EU organizations

The chart and the install script default to the US ingest endpoint (`https://ingest.maple.dev`). With the install script, set `MAPLE_INGEST_ENDPOINT`:

```bash
curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/k8s-infra/install.sh | \
  MAPLE_INGEST_KEY=YOUR_INGEST_KEY \
  MAPLE_CLUSTER_NAME=production \
  MAPLE_INGEST_ENDPOINT=https://ingest.eu.maple.dev \
  MAPLE_INSTALL_YES=1 \
  bash
```

With Helm, add:

```bash
  --set-string maple.ingest.endpoint=https://ingest.eu.maple.dev
```

The command on **Infrastructure → Hosts → Add host → Kubernetes** includes this flag when your organization is in the EU region.

## Install with Terraform or Alchemy

The **Install a collector** dialog's **Kubernetes** tab has an **Install with** toggle: **Helm**, **Alchemy** or **Terraform**. Alchemy and Terraform each give you a file to save (without your key) and a command to deploy it that carries your key. Both install the same `maple-k8s-infra` chart, pinned to version `0.7.1`, into the `maple` namespace, and both target your current `kubectl` context. Copy the snippets from the dialog: they include the EU endpoint when your organization needs it.

The dialog's deploy commands put the key on the command line, so your shell history keeps it. The commands below read it with `read -rs` instead, which does not echo it or save it to history. Paste the key when the shell waits for input.

Both leave pod auto-instrumentation off (`autoInstrumentation.enabled=false` and `autoInstrumentation.operator.enabled=false`), so the [Service map Infrastructure tab](#service-map-infrastructure-tab) env-var injection is not available. The collectors are unaffected. The chart's `Instrumentation` resource fails a first install before the operator's CRDs exist, and Alchemy renders charts without the Helm install hooks the operator needs. Use the Helm command if you want auto-instrumentation.

### Terraform

`maple.tf` uses the `hashicorp/helm` provider (`~> 3.0`) and a `helm_release`:

```hcl
resource "helm_release" "maple_k8s_infra" {
  name             = "maple-k8s-infra"
  repository       = "oci://ghcr.io/mapletechlabs/charts"
  chart            = "maple-k8s-infra"
  version          = "0.7.1"
  namespace        = "maple"
  create_namespace = true

  values = [yamlencode({
    global              = { clusterName = "production" }
    autoInstrumentation = { enabled = false, operator = { enabled = false } }
  })]

  set_sensitive = [{
    name  = "maple.ingestKey.value"
    value = var.maple_ingest_key
  }]
}
```

The file in the dialog also declares the `helm` provider and the `kubeconfig`, `kube_context` and `maple_ingest_key` variables. The apply command writes your kubeconfig path and current context to `maple.auto.tfvars` on the first run and leaves it alone after that, so later plans and destroys reach the same cluster. Install into another cluster from its own directory and state.

```bash
test -f maple.auto.tfvars || { context="$(kubectl config current-context)" &&
  printf 'kubeconfig = "%s"\nkube_context = "%s"\n' "${KUBECONFIG:-$HOME/.kube/config}" "$context" > maple.auto.tfvars; }
read -rs TF_VAR_maple_ingest_key && export TF_VAR_maple_ingest_key
terraform init && terraform apply
```

The state file holds the ingest key. Keep `terraform.tfstate` out of git, or use an encrypted backend.

### Alchemy

`maple.ts` is an Alchemy stack with one `Kubernetes.HelmChart` from `@alchemy.run/kubernetes`. It is written for Alchemy `2.0.0-beta.87` and needs the `helm` CLI:

```bash
bun add alchemy@2.0.0-beta.87 @alchemy.run/kubernetes@2.0.0-beta.87 effect@^4.1.4
```

The stack reads the key from `MAPLE_INGEST_KEY` and the kubeconfig context from `KUBE_CONTEXT`. If `KUBECONFIG` is set, it must name a single file, the one that defines that context. The deploy command sets the context, creates the `maple` namespace and deploys:

```bash
export KUBE_CONTEXT="$(kubectl config current-context)"
kubectl --context "$KUBE_CONTEXT" create namespace maple --dry-run=client -o yaml \
  | kubectl --context "$KUBE_CONTEXT" apply -f -
read -rs MAPLE_INGEST_KEY && export MAPLE_INGEST_KEY
bunx alchemy deploy maple.ts --stage maple
```

The stack remembers the kubeconfig file and context, so a later destroy reaches the same cluster. The namespace is made by the deploy command, not the stack, so a destroy leaves it in place. Alchemy's state keeps the ingest key: keep `.alchemy/` private.

## What gets collected

Enabled by default:

- **Host metrics:** CPU, memory, disk, network and load per node. These fill the [Hosts](/docs/infrastructure/hosts) page.
- **Kubelet and pod metrics:** per-pod CPU usage, and CPU and memory utilization against limits and requests.
- **Cluster metrics:** node conditions, pod phases, deployment availability and namespace phases.
- **OTLP receivers:** gRPC `:4317` and HTTP `:4318` on every node, so in-cluster apps can send traces, logs and metrics to the local agent.

Off by default. Each is one flag on the `helm upgrade --install` command. If you installed with the script, run `helm upgrade` on the same release with `--reuse-values` and the flag:

| Signal                   | Flag                                                | What it adds                                                                                                                                                                                 |
| ------------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pod logs                 | `--set presets.podLogs.enabled=true`                | Container stdout and stderr from pods outside `kube-system`, minus the collector's own. `presets.podLogs.include` and `exclude` change the set. Usually the largest source of ingest volume. |
| Kubernetes events        | `--set presets.k8sEvents.enabled=true`              | Scheduling, image pull, OOM kill and probe failure events, as log records. Low volume. Grants the collector a read of all events.                                                            |
| Collector self-telemetry | `--set presets.collectorSelfTelemetry.enabled=true` | The collectors' own `otelcol_*` metrics, which show dropped data and queue pressure. Low volume.                                                                                             |
| EKS Fargate pod metrics  | `--set presets.fargateMetrics.enabled=true`         | CPU and memory for pods on Fargate, where the node agent cannot run.                                                                                                                         |

The same switches in a values file:

```yaml
presets:
    podLogs:
        enabled: true
    k8sEvents:
        enabled: true
    collectorSelfTelemetry:
        enabled: true
```

Pod logs stay off on GKE Autopilot, which forbids the host mount they need.

In-cluster apps can export to the agent's Service:

```
OTLP gRPC: maple-k8s-infra-agent.maple.svc:4317
OTLP HTTP: http://maple-k8s-infra-agent.maple.svc:4318
```

## Verify

Within about a minute of a healthy rollout:

1. Open **Infrastructure → Hosts**. Your nodes appear with CPU, memory and disk. The **Kubernetes** pages list pods, nodes and workloads.
2. If a view stays empty, check the agent logs: `kubectl -n maple logs -l app.kubernetes.io/component=agent --tail=200`.

## Service map Infrastructure tab

To get a pod-count badge and an Infrastructure tab on each **service** node (correlating your app traces to the workload running them), opt a namespace into env-var injection:

```bash
kubectl annotate namespace shop \
  instrumentation.opentelemetry.io/inject-sdk=maple/maple-default

kubectl rollout restart deployment -n shop
```

The chart bundles the OpenTelemetry Operator and an `Instrumentation/maple-default` resource. It injects downward-API environment variables: `OTEL_EXPORTER_OTLP_ENDPOINT`, and the pod IP, UID, name, namespace and node in `OTEL_RESOURCE_ATTRIBUTES`. Your app's OpenTelemetry SDK reads those on startup. The agent's `k8sattributes` processor then adds `k8s.deployment.name`, `k8s.statefulset.name` or `k8s.daemonset.name` to each span, which joins `service.name` to its workload.

**This only injects environment variables. It does not add an SDK to your app.** Your service must already emit OTLP spans, and its SDK must read the standard `OTEL_*` variables. Most auto-instrumentation agents and Maple's SDKs do.

To opt many namespaces in at install time, list them under `autoInstrumentation.instrumentation.autoInstrumentNamespaces` instead of annotating each one. The chart then owns those namespaces, and keeps them when you uninstall it.

## Per-cloud notes

| Distribution                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| EKS standard, GKE Standard, AKS | Works out of the box.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| EKS Fargate                     | The DaemonSet can't run on Fargate nodes. Keep one EC2 node for the agent, and set `presets.fargateMetrics.enabled=true` so per-pod CPU/memory is scraped via the API-server proxy.                                                                                                                                                                                                                                                                                                                                                        |
| GKE Autopilot                   | Turn on `presets.gkeAutopilot.enabled`. Helm: add `--set presets.gkeAutopilot.enabled=true`. Install script: afterwards, run `helm upgrade` on the same release with `--reuse-values` and that flag. Terraform: add `presets = { gkeAutopilot = { enabled = true } }` to the values. Alchemy: add `presets: { gkeAutopilot: { enabled: true } }`. Autopilot forbids host mounts and ports, so host metrics and pod logs are not collected. Only annotate your own namespaces. Mutating webhooks are rejected on Google-managed namespaces. |
| k3s / kind / k0s                | Works with auto-generated webhook certs (no cert-manager needed).                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Service mesh (Linkerd, Istio)   | Sidecars rewrite source IPs, but the `k8s.pod.uid` / `(name, namespace)` association keys ride inside the OTLP payload and rescue the workload join. No mesh-side config needed.                                                                                                                                                                                                                                                                                                                                                           |

## Troubleshooting

- **No hosts or pods after a few minutes.** Confirm both workloads are `Ready` and look for `k8sattributes` or exporter errors in `kubectl -n maple logs -l app.kubernetes.io/component=agent`.
- **Empty Infrastructure tab on a service.** The namespace annotation wasn't applied, the pods weren't restarted, or your SDK ignores `OTEL_*` env vars. Verify with `kubectl exec -n <ns> <pod> -- env | grep OTEL`.
- **Operator webhook crash-looping.** This is usually a certificate issue. Switch to cert-manager with `opentelemetryOperator.admissionWebhooks.certManager.enabled=true` if your cluster requires it.

If you already run the OpenTelemetry Operator yourself, set `autoInstrumentation.operator.enabled=false`. The `Instrumentation` resource still renders, so you can apply it to your own setup.

## Uninstall

```bash
helm uninstall maple-k8s-infra --namespace maple
```

To stop env-var injection for a namespace without uninstalling, remove the annotation and restart:

```bash
kubectl annotate namespace shop instrumentation.opentelemetry.io/inject-sdk-
kubectl rollout restart deployment -n shop
```
