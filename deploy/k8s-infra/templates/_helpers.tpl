{{/*
Expand the name of the chart.
*/}}
{{- define "maple-k8s-infra.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "maple-k8s-infra.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "maple-k8s-infra.labels" -}}
helm.sh/chart: {{ include "maple-k8s-infra.chart" . }}
app.kubernetes.io/name: {{ include "maple-k8s-infra.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "maple-k8s-infra.selectorLabels" -}}
app.kubernetes.io/name: {{ include "maple-k8s-infra.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "maple-k8s-infra.agent.fullname" -}}
{{- printf "%s-agent" (include "maple-k8s-infra.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "maple-k8s-infra.cluster.fullname" -}}
{{- printf "%s-cluster" (include "maple-k8s-infra.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "maple-k8s-infra.agent.selectorLabels" -}}
{{ include "maple-k8s-infra.selectorLabels" . }}
app.kubernetes.io/component: agent
{{- end -}}

{{/*
The ONE activation predicate for the cluster collector.

The cluster collector is a single Deployment that only exists to host the
cluster-scoped receivers (k8s_cluster, k8s_events, the Fargate prometheus
scrape). It is active when it is switched on AND at least one of those
receivers is enabled — otherwise it would run a collector with no receivers,
or leave behind a ConfigMap/RBAC/ServiceAccount/Service for a workload that
never runs. Every cluster-collector resource must gate on this helper so the
resource set stays coherent for every receiver combination.

Renders "true" or "false".
*/}}
{{- define "maple-k8s-infra.cluster.enabled" -}}
{{- if and .Values.clusterCollector.enabled (or .Values.presets.clusterMetrics.enabled .Values.presets.k8sEvents.enabled .Values.presets.fargateMetrics.enabled .Values.presets.gpuMetrics.enabled) -}}
true
{{- else -}}
false
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.agent.hostMetricsEnabled" -}}
{{- if and .Values.presets.hostMetrics.enabled (not .Values.presets.gkeAutopilot.enabled) -}}
true
{{- else -}}
false
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.agent.podLogsEnabled" -}}
{{- if and .Values.presets.podLogs.enabled (not .Values.presets.gkeAutopilot.enabled) -}}
true
{{- else -}}
false
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.cluster.selectorLabels" -}}
{{ include "maple-k8s-infra.selectorLabels" . }}
app.kubernetes.io/component: cluster-collector
{{- end -}}

{{- define "maple-k8s-infra.image" -}}
{{- if .Values.maple.clickhouseExport.enabled -}}
{{- $img := .Values.maple.clickhouseExport.image -}}
{{- printf "%s:%s" $img.repository ($img.tag | default .Chart.AppVersion) -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository (.Values.image.tag | default .Chart.AppVersion) -}}
{{- end -}}
{{- end -}}

{{/*
Resolve image pullPolicy. clickhouseExport.image.pullPolicy wins when that
mode is enabled, falling back to the top-level image.pullPolicy otherwise.
*/}}
{{- define "maple-k8s-infra.imagePullPolicy" -}}
{{- if .Values.maple.clickhouseExport.enabled -}}
{{- default .Values.image.pullPolicy .Values.maple.clickhouseExport.image.pullPolicy -}}
{{- else -}}
{{- .Values.image.pullPolicy -}}
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.ingestSecretName" -}}
{{- if .Values.maple.ingestKey.existingSecret.name -}}
{{- .Values.maple.ingestKey.existingSecret.name -}}
{{- else -}}
{{- printf "%s-ingest-key" (include "maple-k8s-infra.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.ingestSecretKey" -}}
{{- if .Values.maple.ingestKey.existingSecret.key -}}
{{- .Values.maple.ingestKey.existingSecret.key -}}
{{- else -}}
ingest-key
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.tinybirdSecretName" -}}
{{- if .Values.maple.tinybirdExport.token.existingSecret.name -}}
{{- .Values.maple.tinybirdExport.token.existingSecret.name -}}
{{- else -}}
{{- printf "%s-tinybird-token" (include "maple-k8s-infra.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.tinybirdSecretKey" -}}
{{- if .Values.maple.tinybirdExport.token.existingSecret.key -}}
{{- .Values.maple.tinybirdExport.token.existingSecret.key -}}
{{- else -}}
token
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.clickhouseSecretName" -}}
{{- if .Values.maple.clickhouseExport.password.existingSecret.name -}}
{{- .Values.maple.clickhouseExport.password.existingSecret.name -}}
{{- else -}}
{{- printf "%s-clickhouse-password" (include "maple-k8s-infra.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.clickhouseSecretKey" -}}
{{- if .Values.maple.clickhouseExport.password.existingSecret.key -}}
{{- .Values.maple.clickhouseExport.password.existingSecret.key -}}
{{- else -}}
password
{{- end -}}
{{- end -}}

{{/*
The list of exporters every pipeline ships to, as a YAML inline list. Driven
by maple.{tinybird,clickhouse}Export.enabled / .mode so a single switch flips
both the agent and cluster-collector pipelines together. tinybirdExport and
clickhouseExport are mutually exclusive.
*/}}
{{- define "maple-k8s-infra.pipelineExporters" -}}
{{- if and .Values.maple.tinybirdExport.enabled .Values.maple.clickhouseExport.enabled -}}
{{- fail "maple.tinybirdExport.enabled and maple.clickhouseExport.enabled are mutually exclusive — pick one" -}}
{{- end -}}
{{- if .Values.maple.tinybirdExport.enabled -}}
{{- if eq .Values.maple.tinybirdExport.mode "replace" -}}
[tinybird]
{{- else -}}
[otlphttp/maple, tinybird]
{{- end -}}
{{- else if .Values.maple.clickhouseExport.enabled -}}
{{- if eq .Values.maple.clickhouseExport.mode "replace" -}}
[maple]
{{- else -}}
[otlphttp/maple, maple]
{{- end -}}
{{- else -}}
[otlphttp/maple]
{{- end -}}
{{- end -}}

{{/*
Whether the otlphttp/maple exporter (and its env vars) should be rendered.
True except when one of the alternative exports replaces it entirely.
*/}}
{{- define "maple-k8s-infra.mapleExporterEnabled" -}}
{{- if and .Values.maple.tinybirdExport.enabled (eq .Values.maple.tinybirdExport.mode "replace") -}}
false
{{- else if and .Values.maple.clickhouseExport.enabled (eq .Values.maple.clickhouseExport.mode "replace") -}}
false
{{- else -}}
true
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.agent.serviceAccountName" -}}
{{- if .Values.agent.serviceAccount.create -}}
{{- default (include "maple-k8s-infra.agent.fullname" .) .Values.agent.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.agent.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.cluster.serviceAccountName" -}}
{{- if .Values.clusterCollector.serviceAccount.create -}}
{{- default (include "maple-k8s-infra.cluster.fullname" .) .Values.clusterCollector.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.clusterCollector.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.clusterName" -}}
{{- if .Values.global.clusterName -}}
{{- .Values.global.clusterName -}}
{{- else -}}
{{- .Release.Name -}}
{{- end -}}
{{- end -}}

{{/*
Resolve the OTLP HTTP endpoint that user-app pods should send to.
Falls back to the in-cluster agent Service when no override is set.
The agent Service exposes port 4318 (otlp-http) and is gated on
presets.otlpReceiver.http.enabled.
*/}}
{{- define "maple-k8s-infra.autoInstrument.otlpEndpoint" -}}
{{- if .Values.autoInstrumentation.instrumentation.otlpEndpointOverride -}}
{{- .Values.autoInstrumentation.instrumentation.otlpEndpointOverride -}}
{{- else -}}
{{- printf "http://%s.%s.svc.cluster.local:%d" (include "maple-k8s-infra.agent.fullname" .) .Release.Namespace (int .Values.presets.otlpReceiver.http.containerPort) -}}
{{- end -}}
{{- end -}}

{{- define "maple-k8s-infra.autoInstrument.crNamespacedName" -}}
{{- printf "%s/%s" .Release.Namespace .Values.autoInstrumentation.instrumentation.name -}}
{{- end -}}

{{/*
The ONE deployment-environment projection for this chart.

OTel renamed `deployment.environment` to `deployment.environment.name`. Maple
dual-emits both keys — the canonical one for spec-compliant consumers, the
legacy one because the Tinybird materialized views still pre-extract it. Every
path in this chart (agent collector, cluster collector, auto-instrumentation CR)
must project the value through this helper so a span carries the same keys no
matter which path produced it.

Renders comma-joined `key=value` pairs (OTEL_RESOURCE_ATTRIBUTES form), or the
empty string when global.deploymentEnvironment is unset.
*/}}
{{- define "maple-k8s-infra.deploymentEnvironment.attrPairs" -}}
{{- with .Values.global.deploymentEnvironment -}}
{{- printf "deployment.environment.name=%s,deployment.environment=%s" . . -}}
{{- end -}}
{{- end -}}

{{/*
The same projection as YAML mapping lines, for CRD `resourceAttributes` blocks.
Derived from attrPairs so the key set is defined exactly once.
*/}}
{{- define "maple-k8s-infra.deploymentEnvironment.attrYaml" -}}
{{- $lines := list -}}
{{- range (compact (splitList "," (include "maple-k8s-infra.deploymentEnvironment.attrPairs" .))) -}}
{{- $kv := splitn "=" 2 . -}}
{{- $lines = append $lines (printf "%s: %s" $kv._0 ($kv._1 | quote)) -}}
{{- end -}}
{{- join "\n" $lines -}}
{{- end -}}

{{- define "maple-k8s-infra.resourceAttributes.agent" -}}
{{- $attrs := list "maple.collector.role=agent" (printf "k8s.cluster.name=%s" (include "maple-k8s-infra.clusterName" .)) "k8s.node.name=$(K8S_NODE_NAME)" "host.name=$(K8S_NODE_NAME)" -}}
{{- with (include "maple-k8s-infra.deploymentEnvironment.attrPairs" .) -}}
{{- $attrs = append $attrs . -}}
{{- end -}}
{{- join "," $attrs -}}
{{- end -}}

{{- define "maple-k8s-infra.resourceAttributes.cluster" -}}
{{- $attrs := list "maple.collector.role=cluster" (printf "k8s.cluster.name=%s" (include "maple-k8s-infra.clusterName" .)) -}}
{{- with (include "maple-k8s-infra.deploymentEnvironment.attrPairs" .) -}}
{{- $attrs = append $attrs . -}}
{{- end -}}
{{- join "," $attrs -}}
{{- end -}}

{{- define "maple-k8s-infra.commonEnv" -}}
{{- if eq (include "maple-k8s-infra.mapleExporterEnabled" .) "true" }}
- name: MAPLE_INGEST_ENDPOINT
  value: {{ .Values.maple.ingest.endpoint | quote }}
- name: MAPLE_INGEST_KEY
  valueFrom:
    secretKeyRef:
      name: {{ include "maple-k8s-infra.ingestSecretName" . }}
      key: {{ include "maple-k8s-infra.ingestSecretKey" . }}
      optional: true
{{- end }}
{{- if .Values.maple.tinybirdExport.enabled }}
- name: TINYBIRD_EXPORT_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ include "maple-k8s-infra.tinybirdSecretName" . }}
      key: {{ include "maple-k8s-infra.tinybirdSecretKey" . }}
{{- end }}
{{- if .Values.maple.clickhouseExport.enabled }}
- name: MAPLE_CLICKHOUSE_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "maple-k8s-infra.clickhouseSecretName" . }}
      key: {{ include "maple-k8s-infra.clickhouseSecretKey" . }}
{{- end }}
- name: K8S_CLUSTER_NAME
  value: {{ include "maple-k8s-infra.clusterName" . | quote }}
{{- end -}}

{{- define "maple-k8s-infra.k8sEnv" -}}
- name: K8S_NODE_NAME
  valueFrom:
    fieldRef:
      fieldPath: spec.nodeName
- name: K8S_HOST_IP
  valueFrom:
    fieldRef:
      fieldPath: status.hostIP
- name: K8S_POD_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: K8S_NAMESPACE
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
{{- end -}}

{{- define "maple-k8s-infra.agentMetricReceivers" -}}
{{- $receivers := list -}}
{{- if .Values.presets.otlpReceiver.enabled -}}
{{- $receivers = append $receivers "otlp" -}}
{{- end -}}
{{- if eq (include "maple-k8s-infra.agent.hostMetricsEnabled" .) "true" -}}
{{- $receivers = append $receivers "hostmetrics" -}}
{{- end -}}
{{- if .Values.presets.kubeletMetrics.enabled -}}
{{- $receivers = append $receivers "kubeletstats" -}}
{{- end -}}
{{- printf "[%s]" (join ", " $receivers) -}}
{{- end -}}

{{- define "maple-k8s-infra.agentLogReceivers" -}}
{{- $receivers := list -}}
{{- if .Values.presets.otlpReceiver.enabled -}}
{{- $receivers = append $receivers "otlp" -}}
{{- end -}}
{{- if eq (include "maple-k8s-infra.agent.podLogsEnabled" .) "true" -}}
{{- $receivers = append $receivers "filelog/k8s" -}}
{{- end -}}
{{- printf "[%s]" (join ", " $receivers) -}}
{{- end -}}

{{- define "maple-k8s-infra.baseProcessors" -}}
{{- $processors := list "memory_limiter" -}}
{{- if .Values.processors.kubernetesAttributes.enabled -}}
{{- $processors = append $processors "k8sattributes" -}}
{{- end -}}
{{- if .Values.processors.resourceDetection.enabled -}}
{{- $processors = append $processors "resourcedetection" -}}
{{- end -}}
{{/* `resource/maple_org` is still required for the Tinybird path — Tinybird
     datasources route on the `maple_org_id` resource attribute. The
     ClickHouse path no longer needs it: the mapleexporter (>= 0.1.5)
     stamps OrgID from its own `org_id` config unconditionally. */}}
{{- if and .Values.maple.tinybirdExport.enabled .Values.maple.tinybirdExport.orgId -}}
{{- $processors = append $processors "resource/maple_org" -}}
{{- end -}}
{{- $processors = append $processors "batch" -}}
{{- printf "[%s]" (join ", " $processors) -}}
{{- end -}}
