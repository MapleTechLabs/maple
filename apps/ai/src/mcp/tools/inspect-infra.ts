import {
	DateTime,
	Number as Num,
	Effect,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { type InfraSeriesStats } from "@maple/mcp-outputs"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_DISCOVERY_MAX_HOURS } from "../lib/time"
import * as P from "../lib/params"
import { doc, type DocBlock, type NextCall } from "../lib/tool-doc"
import { WORKLOAD_KINDS, bucketSecondsFor } from "../lib/infra"
import { entityKind } from "../lib/infra-params"
import { RESOURCE_TYPES, cloudOfMisplacedTab, isCloudEntityKind } from "../lib/infra-cloud"
import { logVolumeCall, logsCall, resourceFilterOf, servicesCall, tracesCall } from "../lib/infra-pivots"
import { inspectInfra } from "../lib/infra-inspect"
import { ZONE_DIMENSIONS, ZONE_SECTIONS, inspectProvider, isProviderEntityKind } from "../lib/infra-providers"
import { formatDurationFromMs, formatNumber, formatPercent } from "../lib/format"
import { parseWarehouseDateTime } from "@maple/query-engine"
import type { OrgId, VercelDeploymentSummary } from "@maple/domain/http"
import { VercelIntegrationService } from "@maple/backend-integrations/VercelIntegrationService"
import {
	ENTITY_KIND,
	KIND_METRICS,
	cloudScopeArgs,
	formatBytes,
	readingText,
	formatUptime,
	kindTable,
	summaryLine,
	windowText,
} from "../lib/infra-render"

const TOOL = "inspect_infra"
const WINDOW = P.timeWindow({ defaultHours: 1, maxHours: MCP_DISCOVERY_MAX_HOURS })

const LIST_KIND = {
	host: "hosts",
	pod: "pods",
	node: "nodes",
	workload: "workloads",
	container: "containers",
	cloudflare_zone: "cloudflare_zones",
	cloudflare_worker: "cloudflare_workers",
	railway_service: "railway_services",
	planetscale_database: "planetscale_databases",
	vercel_project: "vercel_projects",
	aws_resource: "aws_resources",
	gcp_workload: "gcp_workloads",
	supabase_project: "supabase_projects",
} as const

/** The metrics behind each non-default Cloudflare zone section. */
const ZONE_SECTION_METRICS = {
	breakdown:
		"Metrics: cloudflare.http.requests.by_* families (path, country, client) and cloudflare.http.requests by host, cache.status and http.status_class, under service.name=cloudflare/<zone>.",
	security:
		"Metrics: cloudflare.firewall.events (by firewall.action, firewall.source, firewall.rule_id), under service.name=cloudflare/<zone>.",
	dns: "Metrics: cloudflare.dns.queries (by dns.response_code, dns.query_name), under service.name=cloudflare/<zone>.",
} as const

const deploymentText = (deployment: VercelDeploymentSummary | null) =>
	deployment === null
		? undefined
		: [
				`${deployment.state} https://${deployment.url}`,
				DateTime.formatIso(DateTime.makeUnsafe(deployment.createdAt)),
				deployment.branch,
				deployment.commitSha?.slice(0, 7),
			]
				.filter((part) => part !== undefined && part !== null)
				.join(", ")

/** A Vercel project's framework and deployments from the polled inventory; empty when unknown. */
const vercelInventoryDetails = (orgId: OrgId, projectId: string | undefined) =>
	projectId === undefined
		? Effect.succeed({})
		: VercelIntegrationService.use((vercel) => vercel.getStatus(orgId)).pipe(
				Effect.map((status): Record<string, string> => {
					const project = status.projects.find((p) => p.id === projectId)
					if (project === undefined) return {}
					const fields: ReadonlyArray<readonly [string, string | undefined]> = [
						["Framework", project.framework ?? undefined],
						["Forwarded", project.forwarded ? undefined : "no: not in the drains' project list"],
						["Production deployment", deploymentText(project.productionDeployment)],
						["Latest deployment", deploymentText(project.latestDeployment)],
					]
					return Rec.fromEntries(
						Arr.flatMap(fields, ([k, v]) => (v === undefined ? [] : [[k, v] as const])),
					)
				}),
				Effect.tapError((error) =>
					Effect.logWarning("inspect_infra could not read the Vercel inventory", error.message),
				),
				Effect.orElseSucceed(() => ({})),
			)

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`

/** Last third against first third: "rising +12.4 pts", "flat". A drop after a peak reads as falling. */
const trend = (stat: InfraSeriesStats): string => {
	const scale = stat.unit === "fraction" ? 100 : 1
	const delta = Num.multiply(stat.change, scale)
	const relative = stat.avg === 0 ? 0 : Num.divideUnsafe(Math.abs(stat.change), Math.abs(stat.avg))
	if (relative < 0.05) return "flat"
	const amount =
		stat.unit === "fraction"
			? `${Math.abs(delta).toFixed(1)} pts`
			: stat.unit === "bytes"
				? `${Num.divideUnsafe(Num.divideUnsafe(Math.abs(stat.change), 1024), 1024).toFixed(0)} MiB`
				: stat.unit === "ms"
					? formatDurationFromMs(Math.abs(stat.change))
					: stat.unit === "count"
						? formatNumber(Num.round(Math.abs(stat.change), 0))
						: Math.abs(delta).toFixed(2)
	return `${stat.change > 0 ? "rising +" : "falling -"}${amount}`
}

const value = (stat: InfraSeriesStats, v: number): string => {
	switch (stat.unit) {
		case "fraction":
			return formatPercent(v)
		case "cores":
			return `${v.toFixed(3)} cores`
		case "load":
			return v.toFixed(2)
		case "bytes":
			return v >= 1024 ** 3
				? `${Num.divideUnsafe(v, 1024 ** 3).toFixed(2)} GiB`
				: `${Num.divideUnsafe(Num.divideUnsafe(v, 1024), 1024).toFixed(0)} MiB`
		case "seconds":
			return v < 60 ? `${v.toFixed(1)}s` : formatUptime(v)
		case "count":
			return formatNumber(Num.round(v, 0))
		case "ms":
			return formatDurationFromMs(v)
	}
}

export function registerInspectInfraTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Inspect Infrastructure",
		description:
			"One infrastructure entity in depth (host, Kubernetes pod/node/workload, container, Cloudflare zone or Worker, Railway service, PlanetScale database, Vercel project, AWS resource, Google Cloud workload, Supabase project): " +
			"identity, then CPU and memory (or the provider's traffic and resources) as min/avg/max/last with the peak time, and its busiest children. A host, pod, node, container or workload ends with the search_traces, search_logs and query_data calls that read its traces, logs and services, resource filter filled in. " +
			"Use after list_infra, or to check whether a slow service was starved: compare the peak time with the incident. " +
			"Same default window as list_infra (1 hour); pass start_time to look further back.",
		parameters: Schema.Struct({
			kind: entityKind("What `name` refers to"),
			name: P.text(
				"Exact name: host.name, k8s.pod.name, k8s.node.name, workload name, or container.name; for an AWS resource or Google Cloud workload the name list_infra shows (ECS service, instance id, function, queue, Cloud Run service, ...); for a Supabase project its project ref",
			),
			namespace: P.optionalText(
				"Kubernetes namespace, when the same pod, workload or GKE container name exists in several",
			),
			host: P.optionalText("Host of a container, when the same container name runs on several hosts"),
			workload_kind: P.optionalOneOf(
				WORKLOAD_KINDS,
				"Kubernetes workload kind. Omit to look the name up under each kind",
			),
			environment: P.optionalText(
				"Railway environment name, when the same service runs in several environments",
			),
			resource_type: P.optionalOneOf(
				RESOURCE_TYPES,
				"AWS resources and Google Cloud workloads: the page tab the name is under, as list_infra's Type column shows it. Omit to look the name up under every tab",
			),
			region: P.optionalText(
				"AWS region, or Google Cloud region, zone or location, when the same name exists in several",
			),
			project: P.optionalText(
				"AWS account id or Google Cloud project, when the same name exists in several",
			),
			cluster: Schema.optional(
				Schema.String.annotate({
					description:
						"Kubernetes, ECS or GKE cluster, when the same node or resource name exists in several",
				}),
			),
			backend: P.optionalText("Google Cloud load balancing: the backend behind the URL map"),
			section: P.optionalOneOf(
				ZONE_SECTIONS,
				"Cloudflare zones only (default traffic): traffic is requests, 5xx, latency, status and cache mix; breakdown ranks by `dimension`; security is firewall events and top rules; dns is queries and top names",
			),
			dimension: P.optionalOneOf(
				ZONE_DIMENSIONS,
				"Cloudflare zones with section=breakdown: what to rank requests by (default path)",
			),
			...WINDOW.fields,
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Inspecting infrastructure", "Checking resource usage"],
		handler: Effect.fn("McpTool.inspectInfra")(function* (params) {
			// A tab of the other cloud finds nothing, which would read as "never seen": say which kind has it.
			const misplaced = cloudOfMisplacedTab(params.kind, params.resource_type)
			if (Option.isSome(misplaced)) {
				return yield* new McpInvalidInputError({
					message: `resource_type="${params.resource_type}" is a tab of kind="${misplaced.value.entity}", not of kind="${params.kind}".`,
					parameter: "resource_type",
				})
			}
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, kind: params.kind })
			const window = { startTime: st, endTime: et }
			const kind = params.kind
			const trimmedCluster = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(params.cluster), Str.trim),
			)
			const providerCluster = trimmedCluster === "" ? undefined : trimmedCluster
			const infraCluster =
				kind === "node" ? trimmedCluster : trimmedCluster === "" ? undefined : trimmedCluster
			const result = yield* withTenantExecutor(
				isProviderEntityKind(kind)
					? inspectProvider(
							{
								kind,
								name: params.name,
								environment: params.environment,
								section: params.section,
								dimension: params.dimension,
								resourceType: params.resource_type,
								region: params.region,
								project: params.project,
								cluster: providerCluster,
								namespace: params.namespace,
								backend: params.backend,
							},
							window,
						)
					: inspectInfra(
							{
								kind,
								name: params.name,
								namespace: params.namespace,
								cluster: infraCluster,
								host: params.host,
								workloadKind: params.workload_kind,
							},
							window,
						),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))
			const inventory =
				kind === "vercel_project" && result.found
					? yield* vercelInventoryDetails(tenant.orgId, result.details?.["Project id"])
					: {}

			return {
				timeRange: { start: st, end: et },
				kind: params.kind,
				name: params.name,
				bucketSeconds: bucketSecondsFor({ startTime: st, endTime: et }),
				...result,
				...Option.match(Option.fromUndefinedOr(result.details), {
					onNone: () => undefined,
					onSome: (details) => ({ details: { ...details, ...inventory } }),
				}),
			}
		}),
		render: (output) => {
			const entity = output.entity
			const scope: Array<readonly [string, string | undefined]> = [
				["Window", windowText(output.timeRange)],
			]
			if (!output.found || entity === undefined) {
				return {
					title: `${output.kind}: ${output.name}`,
					scope,
					empty: {
						message:
							output.fleetCapped === true
								? `No ${output.kind} named "${output.name}" is in the part of the fleet that was read: the read stopped at its row limit, so it may still exist.`
								: `No ${output.kind} named "${output.name}" reported metrics in this window.`,
						hints: [
							...(output.fleetCapped === true
								? ["A shorter start_time/end_time window reads fewer resources."]
								: []),
							`Names are exact; list_infra kind="${LIST_KIND[output.kind]}" search="${output.name}" finds near matches.`,
							"Widen start_time/end_time if it stopped reporting earlier.",
						],
					},
					blocks: [],
					next: [
						doc.next(
							"list_infra",
							{
								kind: LIST_KIND[output.kind],
								search: output.name,
								// A pod that ended in the window is listed only when asked for.
								include_ended: output.kind === "pod" ? true : undefined,
								start_time: output.timeRange.start,
								end_time: output.timeRange.end,
							},
							"find the exact name",
						),
					],
				}
			}
			const cloud = isCloudEntityKind(output.kind)
			const identity: Array<readonly [string, string | undefined]> = [
				["Type", entity.resourceType],
				["Status", entity.attention],
				["Cluster", entity.cluster],
				["Namespace", entity.namespace],
				["Backend", entity.backend],
				["Region", entity.region],
				[
					"Owner",
					entity.workload === undefined
						? undefined
						: `${entity.workloadKind ?? ""}/${entity.workload}`,
				],
				["Node", entity.node],
				["Host", entity.host],
				["Image", entity.image],
				["OS", entity.os],
				["Pods", Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.podCount), String))],
				[
					"Uptime",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(entity.uptimeSeconds), formatUptime),
					),
				],
				[
					"First seen",
					output.firstSeen === undefined
						? undefined
						: Num.subtract(
									parseWarehouseDateTime(output.firstSeen),
									parseWarehouseDateTime(output.timeRange.start),
							  ) < Num.multiply(output.bucketSeconds, 1000)
							? `${output.firstSeen} (the window start: it was already running)`
							: output.firstSeen,
				],
				[
					"Restarts in window",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.restarts), String)),
				],
				[
					output.kind === "cloudflare_worker" || output.kind === "aws_resource"
						? "Account"
						: "Project",
					entity.project,
				],
				["Environment", entity.environment],
				[
					"Replicas",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.replicas), String)),
				],
				["Last seen", entity.lastSeen],
				...Rec.toEntries(output.details ?? {}),
			]
			const both = (a: number | undefined, b: number | undefined, f: (v: number) => string) =>
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(a), (a) =>
						b === undefined ? f(a) : `${f(a)} → ${f(b)}`,
					),
				)
			const isZone = output.kind === "cloudflare_zone"
			// Zones and Vercel projects count requests and their 5xx; Workers count invocations.
			const isRequests =
				isZone || output.kind === "vercel_project" || output.kind === "supabase_project"
			// Window totals for provider kinds: what list_infra showed, before the series below.
			const totals: Array<readonly [string, string | undefined]> = [
				[
					isRequests ? "Requests" : "Invocations",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.requests), formatNumber)),
				],
				[
					isRequests ? "5xx" : "Errors",
					entity.errors === undefined
						? undefined
						: `${formatNumber(entity.errors)} (${formatPercent(entity.errorRate ?? 0)})`,
				],
				[
					"4xx",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.errors4xx), formatNumber)),
				],
				[
					"Cache hit rate",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(entity.cacheHitRate), formatPercent),
					),
				],
				[
					"Bandwidth",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.bytes), formatBytes)),
				],
				[
					output.kind === "supabase_project" ? "WARN+ logs" : "Error logs",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.errorLogs), formatNumber)),
				],
				[
					"Visits",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.visits), formatNumber)),
				],
				[
					"Subrequests",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(entity.subrequests), formatNumber),
					),
				],
				[
					isZone ? "Edge TTFB p50 → p95 → p99" : "Duration p50 → p99",
					isZone
						? entity.latencyP50Ms === undefined
							? undefined
							: Arr.join(
									Arr.map(
										[
											entity.latencyP50Ms,
											entity.latencyP95Ms ?? 0,
											entity.latencyP99Ms ?? 0,
										],
										formatDurationFromMs,
									),
									" → ",
								)
						: both(entity.latencyP50Ms, entity.latencyP99Ms, formatDurationFromMs),
				],
				[
					"Origin p95",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(entity.originP95Ms), formatDurationFromMs),
					),
				],
				["CPU time p50 → p99", both(entity.cpuTimeP50Ms, entity.cpuTimeP99Ms, formatDurationFromMs)],
				[
					"Connections avg → peak",
					both(entity.connections, entity.connectionsPeak, (v) => v.toFixed(1)),
				],
				[
					"Replica lag (worst)",
					Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(entity.replicaLagSeconds),
							(replicaLagSeconds) => `${replicaLagSeconds.toFixed(1)}s`,
						),
					),
				],
				...(output.kind === "planetscale_database"
					? ([
							[
								"CPU peak (busiest pod)",
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(entity.cpuPeak), formatPercent),
								),
							],
							[
								"Memory peak (busiest pod)",
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(entity.memoryPeak), formatPercent),
								),
							],
						] as const)
					: []),
			]
			const always: Array<readonly [string, string | undefined]> = [
				[
					"Fullest disk",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.disk), formatPercent)),
				],
				[
					"Limits",
					entity.unbounded
						? "none set: CPU and memory cannot be measured against a limit"
						: undefined,
				],
			]
			// Window averages from the summary query, shown only when no series covers them.
			const averages: Array<readonly [string, string | undefined]> = [
				[
					"CPU (avg)",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.cpu), formatPercent)),
				],
				[
					"CPU cores (avg)",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(entity.cpuCores), (cpuCores) =>
							cpuCores.toFixed(3),
						),
					),
				],
				[
					"Memory (avg)",
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entity.memory), formatPercent)),
				],
				[
					"Load 15m (avg)",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(entity.load15), (load15) => load15.toFixed(2)),
					),
				],
			]
			const blocks: Array<DocBlock> = [
				doc.fields(
					Arr.filter(
						[...identity, ...totals, ...always, ...(output.series.length === 0 ? averages : [])],
						([, v]) => v !== undefined && v !== "",
					),
				),
			]
			const readings = entity.readings ?? []
			if (readings.length > 0) {
				blocks.push(
					doc.heading("Over the window (a counter's total, a gauge's or percentile's mean)"),
					doc.list(Arr.map(readings, readingText)),
				)
			}
			// A per-pod series names its pod; the entity's own series is the entity.
			const restartsOf = (pod: string | undefined) =>
				pod === undefined
					? entity.restarts
					: output.children?.rows.find((row) => row.name === pod)?.restarts
			// A cloud resource's fraction can be a ratio where high is good, and none reports restarts.
			const drops = Arr.filter(
				cloud ? [] : output.series,
				(s) => s.unit === "fraction" && s.max >= 0.9 && s.last <= Num.multiply(s.max, 0.6),
			)
			// The workload average mirrors its hottest pod's drop; say it once, about the pod.
			const notices = Arr.map(
				Arr.some(drops, (s) => s.group !== undefined)
					? Arr.filter(drops, (s) => s.group !== undefined)
					: drops,
				(s) => {
					const restarts = restartsOf(s.group)
					const who = s.group === undefined ? s.label : `${s.group}'s ${s.label}`
					const reason = s.group === undefined ? output.details?.["last terminated"] : undefined
					const cause =
						restarts === undefined
							? "most likely a restart (OOM kill or eviction); no restart count is collected for it"
							: restarts > 0
								? reason
									? `with ${plural(restarts, "container restart")} recorded in the window (last terminated: ${reason})`
									: `with ${plural(restarts, "container restart")} recorded in the window: consistent with an OOM kill`
								: "with no restart recorded, so usage fell on its own"
					return `${who} reached ${formatPercent(s.max)} at ${s.maxAt}, then fell to ${formatPercent(s.last)} by the end of the window, ${cause}.`
				},
			)
			if (output.series.length > 0) {
				blocks.push(
					doc.heading(
						`Over the window (${output.series[0]?.points ?? 0} buckets of ${formatUptime(output.bucketSeconds)}; min/avg/max of bucket averages)`,
					),
					doc.table(
						["Metric", "Min", "Avg", "Max", "Peak at", "Last", "Trend"],
						Arr.map(output.series, (s) => [
							s.group === undefined ? s.label : `${s.label} (${s.group})`,
							value(s, s.min),
							value(s, s.avg),
							value(s, s.max),
							s.maxAt,
							value(s, s.last),
							trend(s),
						]),
					),
				)
				if ((output.seriesOmitted ?? 0) > 0) {
					blocks.push(
						doc.text(
							`${output.seriesOmitted} more label value${output.seriesOmitted === 1 ? " is" : "s are"} not shown: each metric keeps its busiest ones.`,
						),
					)
				}
			} else if ((output.breakdowns ?? []).length === 0) {
				blocks.push(doc.text("No time series in this window."))
			}
			for (const breakdown of output.breakdowns ?? []) {
				blocks.push(
					doc.heading(breakdown.title),
					breakdown.rows.length === 0
						? doc.text("Nothing recorded in this window.")
						: doc.table(
								[breakdown.keyLabel, ...breakdown.valueLabels],
								Arr.map(breakdown.rows, (row) => [
									row.key,
									...Arr.map(row.values, (v, i) =>
										breakdown.valueLabels[i] === "Share"
											? formatPercent(v)
											: breakdown.valueLabels[i] === "Bytes"
												? formatBytes(v)
												: formatNumber(Num.round(v, 0)),
									),
								]),
							),
				)
			}
			blocks.push(
				doc.text(
					output.section === undefined || output.section === "traffic"
						? KIND_METRICS[LIST_KIND[output.kind]]
						: ZONE_SECTION_METRICS[output.section],
				),
			)
			const children = output.children
			if (children !== undefined) {
				blocks.push(
					doc.heading(
						children.kind === "pods"
							? "Pods, closest to a limit first"
							: "Containers, busiest first",
					),
					doc.text(summaryLine(children)),
					kindTable(children),
				)
			}
			const resource = resourceFilterOf({
				kind: output.kind,
				name: output.name,
				workloadKind: entity.workloadKind,
				namespace: entity.namespace,
				cluster: entity.cluster,
				host: entity.host,
				details: output.details,
			})
			const peak = (cloud ? [] : output.series).reduce<InfraSeriesStats | undefined>(
				(best, s) => (s.unit === "fraction" && (best === undefined || s.max > best.max) ? s : best),
				undefined,
			)
			const atPeak =
				peak !== undefined && peak.max >= 0.9
					? ` around the ${peak.label} peak at ${peak.maxAt}`
					: undefined
			const window = { start_time: output.timeRange.start, end_time: output.timeRange.end }
			const otherSections: Array<NextCall> =
				output.kind === "cloudflare_zone"
					? Arr.map(
							Arr.filter(ZONE_SECTIONS, (section) => section !== (output.section ?? "traffic")),
							(section) =>
								doc.next(
									TOOL,
									{ kind: output.kind, name: output.name, section, ...window },
									section === "breakdown"
										? "top paths by requests and 5xx (dimension= host, country, method, ...)"
										: section === "security"
											? "firewall events and the rules that fired"
											: section === "dns"
												? "DNS queries, NXDOMAIN and top names"
												: "requests, 5xx and latency over the window",
								),
						)
					: []
			const next: Array<NextCall> = [
				...otherSections,
				...(children?.rows[0] === undefined
					? []
					: [
							doc.next(
								TOOL,
								{
									kind: ENTITY_KIND[children.kind],
									name: children.rows[0].name,
									namespace: children.rows[0].namespace,
									host: children.kind === "containers" ? children.rows[0].host : undefined,
									...cloudScopeArgs(children.kind, children.rows[0]),
									start_time: output.timeRange.start,
									end_time: output.timeRange.end,
								},
								`drill into ${children.rows[0].name}`,
							),
						]),
				...Option.match(resource, {
					onNone: () => [],
					onSome: (filter) => [
						...(filter.traced
							? [
									tracesCall(
										filter,
										window,
										`traces of spans that ran on this ${output.kind}${atPeak ?? ""}`,
										true,
									),
									servicesCall(
										filter,
										window,
										`services running on this ${output.kind}, by span count`,
									),
								]
							: []),
						logsCall(filter, window, `log entries from this ${output.kind}, newest first`),
						logVolumeCall(
							filter,
							window,
							`log volume by severity ${atPeak === undefined ? `from this ${output.kind}` : Str.trim(atPeak)}`,
						),
					],
				}),
			]
			return {
				title: `${output.kind}: ${entity.name}`,
				scope: output.section === undefined ? scope : [...scope, ["Section", output.section]],
				blocks,
				notices,
				next,
			}
		},
	})
}
