import { Number as Num, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import type { InfraEntityRow, InfraKindSection } from "@maple/mcp-outputs"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_DISCOVERY_MAX_HOURS } from "../lib/time"
import * as P from "../lib/params"
import { doc, type DocBlock, type NextCall } from "../lib/tool-doc"
import { infraPresence, listInfraKind, WORKLOAD_KINDS, type InfraFilters } from "../lib/infra"
import {
	INFRA_KINDS,
	PROVIDER_KINDS,
	isProviderKind,
	optionalInfraKind,
	type ProviderKind,
} from "../lib/infra-params"
import { PROVIDER_OF, listProviderKind } from "../lib/infra-providers"
import { RESOURCE_TYPES, cloudOfMisplacedTab, isCloudKind } from "../lib/infra-cloud"
import { resourceFilterOf, tracesCall } from "../lib/infra-pivots"
import { IntegrationInventoryService } from "@maple/backend-integrations/IntegrationInventoryService"
import {
	CLOUD_SOURCE,
	ENTITY_KIND,
	KIND_METRICS,
	cloudScopeArgs,
	KIND_NOUN,
	hottest,
	kindTable,
	statusOf,
	summaryLine,
	cappedWithoutMatch,
	fleetCappedLine,
	windowText,
} from "../lib/infra-render"
import { orFallback } from "../lib/fallback"

const TOOL = "list_infra"
const WINDOW = P.timeWindow({ defaultHours: 1, maxHours: MCP_DISCOVERY_MAX_HOURS })

const SORTS = ["saturation", "cpu", "memory", "name", "last_seen"] as const
const STATUSES = ["hot", "at_limit", "no_limits"] as const
/** Rows per kind in the all-kinds overview: enough to spot the hot ones. */
const OVERVIEW_ROWS = 5

/** The filters each kind can apply; search and status apply to every kind. */
const KIND_FILTERS = {
	hosts: new Set<keyof InfraFilters>(["host"]),
	pods: new Set<keyof InfraFilters>([
		"namespace",
		"cluster",
		"node",
		"workload",
		"workloadKind",
		"environment",
	]),
	nodes: new Set<keyof InfraFilters>(["cluster", "node", "environment"]),
	workloads: new Set<keyof InfraFilters>([
		"namespace",
		"cluster",
		"workload",
		"workloadKind",
		"environment",
	]),
	containers: new Set<keyof InfraFilters>(["host", "workload", "environment"]),
	cloudflare_zones: new Set<keyof InfraFilters>(),
	cloudflare_workers: new Set<keyof InfraFilters>(),
	railway_services: new Set<keyof InfraFilters>(["environment"]),
	planetscale_databases: new Set<keyof InfraFilters>(),
	vercel_projects: new Set<keyof InfraFilters>(),
	aws_resources: new Set<keyof InfraFilters>(["cluster", "resourceType", "region", "project"]),
	gcp_workloads: new Set<keyof InfraFilters>(["cluster", "namespace", "resourceType", "region", "project"]),
	supabase_projects: new Set<keyof InfraFilters>(),
} satisfies Record<(typeof INFRA_KINDS)[number], ReadonlySet<keyof InfraFilters>>
const SCOPING_FILTERS: ReadonlyArray<keyof InfraFilters> = [
	"host",
	"namespace",
	"cluster",
	"node",
	"workload",
	"workloadKind",
	"environment",
	"resourceType",
	"region",
	"project",
]

interface SectionRow {
	readonly section: InfraKindSection
	readonly row: InfraEntityRow
}

/** In an overview, a kind that cannot apply a given filter would list unrelated rows; leave it out. */
const supports =
	(filters: InfraFilters) =>
	(kind: (typeof INFRA_KINDS)[number]): boolean =>
		Arr.every(SCOPING_FILTERS, (key) => filters[key] === undefined || KIND_FILTERS[kind].has(key))

/** The provider kinds whose integration is connected. Postgres only; a failed read just skips them. */
const connectedProviderKinds = (orgId: Parameters<IntegrationInventoryService["Service"]["list"]>[0]) =>
	Effect.gen(function* () {
		const inventory = yield* IntegrationInventoryService
		const connected = yield* inventory.list(orgId).pipe(
			Effect.map(
				(result) =>
					new Set<string>(Arr.map(result.integrations, (integration) => integration.provider)),
			),
			orFallback("connected integrations", () => new Set<string>()),
		)
		return Arr.filter(PROVIDER_KINDS, (kind) => connected.has(PROVIDER_OF[kind]))
	})

export function registerListInfraTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "List Infrastructure",
		description:
			"Hosts, Kubernetes pods/nodes/workloads, Docker containers and connected-integration infrastructure (Cloudflare, Railway, PlanetScale, Vercel, AWS, Google Cloud, Supabase), " +
			"closest to a limit first: CPU, memory and disk use against limits. Without `kind`, an overview of every kind that reports with the top 5 of each. " +
			"Status reflects the window peak, not the latest sample. AWS resources and Google Cloud workloads list every tab of their page in one table; `resource_type` keeps one. Then inspect_infra for one entity over time.",
		parameters: Schema.Struct({
			kind: optionalInfraKind("Which kind to list. Omit for an overview of every kind that reports"),
			search: P.optionalText("Case-insensitive substring of the entity name"),
			namespace: P.optionalText("Only this Kubernetes namespace (pods, workloads, GKE containers)"),
			cluster: P.optionalText(
				"Only this Kubernetes cluster (pods, nodes, workloads, GKE containers), or ECS cluster",
			),
			node: P.optionalText("Only pods on this Kubernetes node"),
			host: P.optionalText("Only containers on this host"),
			workload: P.optionalText(
				"Only pods owned by this workload (of any kind unless workload_kind is set), or containers of this compose service",
			),
			workload_kind: P.optionalOneOf(
				WORKLOAD_KINDS,
				"Kubernetes workload kind (workloads, and the pods they own)",
			),
			environment: P.environment(
				"Only this deployment environment (pods, nodes, workloads, containers), or Railway environment name",
			),
			resource_type: P.optionalOneOf(
				RESOURCE_TYPES,
				"AWS resources and Google Cloud workloads: only this tab of the page (AWS: ecs, ec2, loadBalancers, rds, lambda, sqs; Google Cloud: cloudRun, cloudFunctions, gke, computeEngine, cloudSql, pubsub, loadBalancing)",
			),
			region: P.optionalText("Only this AWS region, or Google Cloud region, zone or location"),
			project: P.optionalText("Only this AWS account id or Google Cloud project"),
			status: P.optionalOneOf(
				STATUSES,
				"hot: peak at 60% or more of a limit (hosts: average CPU/memory or fullest disk); at_limit: 90% or more; no_limits: pods and workloads with no CPU or memory limit. Cloudflare kinds: hot is a 1% error rate, at_limit 5%. AWS resources: hot is what the page flags warn or crit, at_limit crit. Google Cloud workloads are not judged: status matches none",
			),
			include_ended: P.optionalFlag(
				"Pods only: also list pods that stopped reporting during the window (rollouts, OOM kills)",
			),
			sort: P.optionalOneOf(SORTS, "Sort order (default saturation: closest to a limit first)"),
			limit: P.limit({ default: 20, max: 200, noun: "rows per kind" }),
			...WINDOW.fields,
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing infrastructure", "Checking hosts, pods, containers and providers"],
		handler: Effect.fn("McpTool.listInfra")(function* (params) {
			// A tab of the other cloud matches nothing here, and an empty list would blame the integration.
			const listing = Option.map(
				cloudOfMisplacedTab(params.kind, params.resource_type),
				(cloud) => cloud.list,
			)
			if (Option.isSome(listing)) {
				return yield* new McpInvalidInputError({
					message: `resource_type="${params.resource_type}" is a tab of ${KIND_NOUN[listing.value]}, not of ${params.kind === undefined ? "this kind" : KIND_NOUN[params.kind]}.`,
					parameter: "resource_type",
					example: `list_infra kind="${listing.value}" resource_type="${params.resource_type}"`,
				})
			}
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const tenant = yield* CurrentMcpTenant
			const sort = params.sort ?? "saturation"
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, kind: params.kind ?? "overview" })
			const window = { startTime: st, endTime: et }
			const filters = {
				search: params.search,
				namespace: params.namespace,
				cluster: params.cluster,
				node: params.node,
				host: params.host,
				workload: params.workload,
				workloadKind: params.workload_kind,
				environment: params.environment,
				resourceType: params.resource_type,
				region: params.region,
				project: params.project,
				status: params.status,
				includeEnded: params.include_ended,
			}
			// A cloud kind's rows carry only its own scoping fields: any other filter drops every row.
			const cloudKind = params.kind !== undefined && isCloudKind(params.kind) ? params.kind : undefined
			const unusable =
				cloudKind === undefined
					? Option.none()
					: Arr.findFirst(
							SCOPING_FILTERS,
							(key) => filters[key] !== undefined && !KIND_FILTERS[cloudKind].has(key),
						)
			if (cloudKind !== undefined && Option.isSome(unusable)) {
				const takes = Arr.map(
					Arr.filter(SCOPING_FILTERS, (key) => KIND_FILTERS[cloudKind].has(key)),
					Str.camelToSnake,
				)
				return yield* new McpInvalidInputError({
					message: `${KIND_NOUN[cloudKind]} cannot be filtered by ${Str.camelToSnake(unusable.value)}: their rows have none. kind="${cloudKind}" takes ${Arr.join([...takes, "search", "status"], ", ")}.`,
					parameter: Str.camelToSnake(unusable.value),
				})
			}

			// Provider kinds cost a fleet rollup each, so the overview only reads the connected ones.
			const providerKinds: ReadonlyArray<ProviderKind> =
				params.kind === undefined
					? yield* connectedProviderKinds(tenant.orgId)
					: isProviderKind(params.kind)
						? [params.kind]
						: []
			const { reporting, sections } = yield* withTenantExecutor(
				Effect.gen(function* () {
					const collectorReporting =
						params.kind !== undefined && isProviderKind(params.kind)
							? []
							: yield* infraPresence(window)
					const limit =
						params.kind === undefined
							? Num.ReducerMin.combine(params.limit, OVERVIEW_ROWS)
							: params.limit
					const collectorKinds =
						params.kind === undefined
							? Arr.filter(collectorReporting, supports(filters))
							: isProviderKind(params.kind)
								? []
								: [params.kind]
					const collectorSections = yield* Effect.forEach(
						collectorKinds,
						(kind) => listInfraKind(kind, { window, filters, sort, limit }),
						{ concurrency: 3 },
					)
					const providerResults = yield* Effect.forEach(
						params.kind === undefined
							? Arr.filter(providerKinds, supports(filters))
							: providerKinds,
						(kind) => listProviderKind(kind, { window, filters, sort, limit }),
						{ concurrency: 3 },
					)
					return {
						reporting: [
							...collectorReporting,
							...Arr.map(
								Arr.filter(providerResults, (r) => r.reported),
								(r) => r.section.kind,
							),
						],
						sections: [...collectorSections, ...Arr.map(providerResults, (r) => r.section)],
					}
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))
			yield* Effect.annotateCurrentSpan(
				"result.rowCount",
				Arr.reduce(sections, 0, (sum, section) => Num.sum(sum, section.rows.length)),
			)

			return {
				timeRange: { start: st, end: et },
				reporting,
				sections,
				...Option.match(Option.fromUndefinedOr(params.kind), {
					onNone: () => undefined,
					onSome: (kind) => ({ kind }),
				}),
				...Option.match(Option.fromUndefinedOr(params.search), {
					onNone: () => undefined,
					onSome: (search) => ({ search }),
				}),
				...Option.match(Option.fromUndefinedOr(params.sort), {
					onNone: () => undefined,
					onSome: (sort) => ({ sort }),
				}),
				...Option.match(Option.fromUndefinedOr(params.status), {
					onNone: () => undefined,
					onSome: (status) => ({ status }),
				}),
			}
		}),
		render: (output) => {
			const notices: Array<string> = []
			// A cloud kind nobody connected is an empty list with where its rows come from, not a notice.
			const unconnected =
				output.kind !== undefined &&
				isCloudKind(output.kind) &&
				!output.reporting.includes(output.kind)
					? output.kind
					: undefined
			if (
				output.kind !== undefined &&
				unconnected === undefined &&
				!output.reporting.includes(output.kind)
			) {
				notices.push(
					output.reporting.length === 0
						? `No ${KIND_NOUN[output.kind]} report metrics in this window, and neither does any other kind.`
						: `No ${KIND_NOUN[output.kind]} report metrics in this window. Reporting: ${Arr.join(output.reporting, ", ")}.`,
				)
			}
			// Without this, "nothing matched status" would read as "nothing is hot".
			if (output.kind === "gcp_workloads" && output.status !== undefined) {
				notices.push(
					"Google Cloud workloads are not judged against a threshold, so `status` matches none of them. Drop it and read the metrics, or inspect_infra one workload over time.",
				)
			}
			const nonEmpty = Arr.filter(output.sections, (section) => section.rows.length > 0)
			// With nothing shown at all, the empty state's hints carry these instead.
			if (nonEmpty.length > 0) notices.push(...cappedWithoutMatch(output.sections))
			const window = { start_time: output.timeRange.start, end_time: output.timeRange.end }
			const blocks: Array<DocBlock> = Arr.flatMap(nonEmpty, (section) => {
				return [
					doc.heading(KIND_NOUN[section.kind]),
					doc.text(summaryLine(section, output.status)),
					...Arr.map(Option.toArray(fleetCappedLine(section)), doc.text),
					kindTable(section),
					doc.text(KIND_METRICS[section.kind]),
					...(section.truncated && output.kind === undefined
						? [doc.text(`More ${KIND_NOUN[section.kind]}: list_infra kind="${section.kind}".`)]
						: []),
				]
			})
			// A search that names one entity exactly is a request to look at that entity.
			const exact = Arr.flatMap(nonEmpty, (section) =>
				Arr.map(
					Arr.filter(section.rows, (row) => row.name === output.search),
					(row) => ({ section, row }),
				),
			)
			const exactNext: Array<NextCall> = Arr.map(exact, ({ section, row }) =>
				doc.next(
					"inspect_infra",
					{
						kind: ENTITY_KIND[section.kind],
						name: row.name,
						namespace: row.namespace,
						host: section.kind === "containers" ? row.host : undefined,
						environment: section.kind === "railway_services" ? row.environment : undefined,
						...cloudScopeArgs(section.kind, row),
						...(section.kind === "nodes" ? { cluster: row.cluster ?? "" } : undefined),
						...window,
					},
					section.kind === "nodes"
						? `${row.name}: its pods, CPU over the window and peer nodes`
						: `${row.name} over the window`,
				),
			)
			const next: Array<NextCall> = Arr.flatMap(nonEmpty, (section) => {
				const hot = hottest(section)
				const target = hot ?? section.rows[0]
				if (target === undefined) return []
				return [
					doc.next(
						"inspect_infra",
						{
							kind: ENTITY_KIND[section.kind],
							name: target.name,
							namespace: target.namespace,
							host: section.kind === "containers" ? target.host : undefined,
							environment: section.kind === "railway_services" ? target.environment : undefined,
							...cloudScopeArgs(section.kind, target),
							...(section.kind === "nodes" ? { cluster: target.cluster ?? "" } : undefined),
							workload_kind:
								section.kind === "workloads" && target.workloadKind !== undefined
									? target.workloadKind
									: undefined,
							...window,
						},
						hot !== undefined
							? `${target.name} (${statusOf(hot, section.kind)}): see when it peaked`
							: statusOf(target, section.kind) !== ""
								? `${target.name} (${statusOf(target, section.kind)}): see when it started`
								: `see ${target.name} over the same window`,
					),
				]
			})
			// From a named or flagged entity to the traces of spans that ran on it.
			const flagged: ReadonlyArray<SectionRow> =
				output.kind === undefined
					? []
					: Arr.flatMap(nonEmpty, (section) =>
							Arr.map(Option.toArray(Option.fromNullishOr(hottest(section))), (row) => ({
								section,
								row,
							})),
						)
			const pivotRows: ReadonlyArray<SectionRow> = [
				...exact,
				...Arr.filter(flagged, (hot) => !Arr.some(exact, (named) => named.row === hot.row)),
			]
			const pivots: Array<NextCall> = Arr.flatMap(pivotRows, ({ section, row }) =>
				Arr.map(
					Option.toArray(
						Option.filter(
							resourceFilterOf({
								kind: ENTITY_KIND[section.kind],
								name: row.name,
								workloadKind: row.workloadKind,
								namespace: row.namespace,
								cluster: row.cluster,
							}),
							// A container row has no id, and its name repeats across hosts: inspect_infra first.
							(filter) => filter.traced && section.kind !== "containers",
						),
					),
					(filter) => tracesCall(filter, window, `traces of spans that ran on ${row.name}`),
				),
			)
			const truncatedSingle = output.kind !== undefined ? nonEmpty[0] : undefined
			return {
				title:
					output.kind === undefined
						? "Infrastructure overview"
						: `Infrastructure: ${KIND_NOUN[output.kind]}`,
				scope: [
					["Window", `${windowText(output.timeRange)}; start_time widens it`],
					[
						"Reporting",
						output.reporting.length === 0 ? "nothing" : Arr.join(output.reporting, ", "),
					],
					["Search", output.search],
					["Sort", output.sort],
				],
				...(nonEmpty.length === 0
					? {
							empty: {
								message:
									unconnected !== undefined
										? `No ${KIND_NOUN[unconnected]} reported in this window.`
										: output.reporting.length === 0
											? "No infrastructure metrics in this window: no hostmetrics, kubeletstats or docker stats receivers are reporting, and no connected Cloudflare, Railway, PlanetScale, Vercel, AWS, Google Cloud or Supabase integration wrote data."
											: "Nothing matched these filters.",
								hints:
									unconnected !== undefined
										? [CLOUD_SOURCE[unconnected]]
										: output.reporting.length === 0
											? [
													"Widen start_time/end_time if the collector was down.",
													"Infra pages need an OpenTelemetry Collector with the hostmetrics, kubeletstats or docker_stats receiver, or a connected integration; list_integrations shows which are connected and healthy.",
												]
											: [
													"Drop search/namespace/status, or pick a kind from Reporting.",
													...Arr.flatMap(output.sections, (section) =>
														Option.toArray(fleetCappedLine(section)),
													),
												],
							},
						}
					: undefined),
				blocks,
				notices,
				...(truncatedSingle?.truncated === true
					? {
							truncation: {
								shown: truncatedSingle.rows.length,
								noun: KIND_NOUN[truncatedSingle.kind],
							},
						}
					: undefined),
				next: [
					...exactNext,
					...Arr.filter(
						next,
						(call) =>
							!Arr.some(
								exactNext,
								(e) => e.args.name === call.args.name && e.args.cluster === call.args.cluster,
							),
					),
					...pivots,
					...(output.reporting.length === 0
						? [
								doc.next(
									"list_integrations",
									{},
									"check which integrations are connected and polling",
								),
							]
						: []),
				],
			}
		},
	})
}
