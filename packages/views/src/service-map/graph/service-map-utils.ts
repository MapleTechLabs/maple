import type { ServiceIdentity } from "@maple/domain/service-identity"
import type { EdgeBase as Edge, NodeBase as Node } from "@xyflow/system"
import { HYPERDRIVE_DB_NAMESPACE } from "@maple/domain/tinybird/db-query-shape-sql"
import { getServiceColor, getValueHue } from "@maple/ui/lib/colors"
import { type ErrorRateLevel, errorRateLevel } from "@maple/ui/lib/error-rate"
import type {
	PlanetScaleDatabaseStat,
	ServiceMapCloudflareRow,
	ServiceMapDbEdgeRow,
	ServiceMapEdgeRow,
	ServiceMapOverviewRow,
	ServiceMapWorkloadRow,
	ServicePlatform,
} from "./service-map-types"
import {
	CLOUDFLARE_COLOR,
	getDbNodeColor,
	PLANETSCALE_COLOR,
	resolveDbNodeStyle,
} from "./service-map-db-style"
import {
	matchHyperdriveConfigs,
	type HyperdriveConfigInput,
	type HyperdriveNodeInfo,
} from "./service-map-hyperdrive"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

interface ServiceNodeInfra {
	podCount: number
	workloadCount: number
}

type ServiceNodeKind = "service" | "database" | "namespaceAggregate"

export type ServiceMapColorMode = "service" | "health" | "platform"

/** Cloudflare brand orange, accent for the detail-panel overlay section. */
export { CLOUDFLARE_COLOR }

/**
 * Cloudflare direct-integration analytics overlaid onto an instrumented Worker
 * node whose script name matched (by service name or `faas.name`).
 */
export interface CloudflareNodeMetrics {
	kind: "worker"
	requests: number
	errorRate: number
	/** Wall-time duration p99. */
	latencyP99Ms: number
	/** CPU time p99. */
	cpuP99Ms?: number | undefined
}

/**
 * PlanetScale integration data overlaid onto a trace-derived DB node whose
 * namespace matched a database in the org's polled PlanetScale inventory.
 * `stats` is absent when the inventory matched but no scraped metrics landed
 * in the window (branding still applies).
 */
export interface PlanetScaleNodeMetrics {
	/** Product kind from the inventory: "mysql" (Vitess) or "postgresql". */
	kind: string
	/** Inventory database name (canonical casing). */
	database: string
	branchCount: number
	/** Branch identities from the inventory (name + production/ready flags). */
	branches: ReadonlyArray<{ name: string; production: boolean; ready: boolean }>
	stats?: PlanetScaleDatabaseStat | undefined
}

export interface ServiceNodeData {
	/** An endpoint known only through a recorded binding, with no measured health. */
	declaredOnly?: boolean
	label: string
	kind: ServiceNodeKind
	throughput: number
	tracedThroughput: number
	hasSampling: boolean
	samplingWeight: number
	errorRate: number
	avgLatencyMs: number
	hasMultipleEnvironments?: boolean
	/**
	 * A real merged-tDigest p95: from `serviceOverview` on a service node, from the
	 * edge rollup's digest on a database node. Undefined on a database node whose
	 * window predates migration 0022 and therefore has no digest to merge.
	 */
	p95LatencyMs?: number | undefined
	/**
	 * Database nodes only: the window's slowest call. Deliberately a separate field
	 * from `p95LatencyMs` — sharing one is what let a max render under a "p95"
	 * label for months. It is the fallback when no digest exists, and the card
	 * relabels itself to "max" when it shows this instead.
	 */
	maxLatencyMs?: number | undefined
	selected: boolean
	infra?: ServiceNodeInfra | undefined
	/** The platform resource the service runs as ("Cloud Run"). */
	runsOn?: string | undefined
	platform?: ServicePlatform | undefined
	runtime?: string | undefined
	/** What kind of service it is and its framework; absent on database and external nodes. */
	identity?: ServiceIdentity | undefined
	dbSystem?: string | undefined
	/** Database identity (db.namespace et al.); "" for the generic per-system node. */
	dbNamespace?: string | undefined
	/** Overlaid onto matched instrumented Workers from the direct integration. */
	cloudflare?: CloudflareNodeMetrics | undefined
	/** Overlaid onto DB nodes matched against the org's PlanetScale inventory. */
	planetscale?: PlanetScaleNodeMetrics | undefined
	/** On the collapsed Hyperdrive node: the org's configs resolved against the PlanetScale inventory. */
	hyperdrive?: ReadonlyArray<HyperdriveNodeInfo> | undefined
	colorMode?: ServiceMapColorMode | undefined
	/** OTel `service.namespace`, when defined. Drives namespace-cluster layout + dotted boxes. */
	namespace?: string | undefined
	/** For `namespaceAggregate` nodes: number of services collapsed into this node. */
	nsMemberCount?: number | undefined
	/** Rendered at reduced opacity (focus mode dims non-neighbors). */
	dimmed?: boolean | undefined
	[key: string]: unknown
}

const PLATFORM_COLORS: Record<ServicePlatform | "unknown", string> = {
	kubernetes: "var(--map-kubernetes)",
	cloudflare: CLOUDFLARE_COLOR,
	gcp: "var(--map-gcp)",
	// Vercel's mark is monochrome; a cool violet keeps it apart from "unknown"'s slate.
	vercel: "var(--map-vercel)",
	lambda: "var(--map-lambda)",
	web: "var(--map-web)",
	unknown: "var(--map-unknown)",
} satisfies Record<ServicePlatform | "unknown", string>

export function getPlatformColor(platform: ServicePlatform | undefined): string {
	return PLATFORM_COLORS[platform ?? "unknown"]
}

const HEALTH_COLOR = {
	crit: "var(--severity-error)",
	warn: "var(--severity-warn)",
	neutral: "var(--severity-info)",
} satisfies Record<ErrorRateLevel, string>

export function getHealthColor(errorRate: number): string {
	return HEALTH_COLOR[errorRateLevel(errorRate)]
}

/**
 * Color used for a service-map node's throughput bar / minimap fill / legend swatch.
 *
 * Database nodes always use their per-system brand color regardless of mode —
 * the "color by" affordance is for slicing service nodes only.
 */
export function getServiceMapNodeColor(
	data: Pick<
		ServiceNodeData,
		| "label"
		| "kind"
		| "declaredOnly"
		| "errorRate"
		| "platform"
		| "dbSystem"
		| "dbNamespace"
		| "planetscale"
	>,
	mode: ServiceMapColorMode,
): string {
	if (data.declaredOnly) return "var(--muted-foreground)"
	if (data.kind === "database") {
		return data.planetscale ? PLANETSCALE_COLOR : getDbNodeColor(data.dbSystem, data.dbNamespace ?? "")
	}
	if (data.kind === "namespaceAggregate") {
		// Match the dotted namespace box's hue so the collapsed node reads as
		// "that box, folded up" — except in health mode, where health wins.
		if (mode === "health") return getHealthColor(data.errorRate)
		return `oklch(from var(--map-namespace) l c ${getValueHue(data.label) ?? 0})`
	}
	switch (mode) {
		case "health":
			return getHealthColor(data.errorRate)
		case "platform":
			return getPlatformColor(data.platform)
		case "service":
		default:
			return getServiceColor(data.label)
	}
}

export type EdgeWiring = {
	readonly status: "observedOnly" | "unverified" | "confirmed" | "declaredOnly"
	/** Only exact service pairs can point to an individual declaration. */
	readonly declaration?: {
		readonly binding: string
		readonly deployment: string
		readonly outcome: "succeeded" | "failed"
		readonly href: string
	}
}

export interface ServiceEdgeData {
	wiring?: EdgeWiring | undefined
	callCount: number
	callsPerSecond: number
	estimatedCallsPerSecond: number
	errorCount: number
	errorRate: number
	avgDurationMs: number
	/** Slowest call on this edge, not a percentile. */
	maxDurationMs: number
	hasSampling: boolean
	/** Rendered near-invisible (focus mode dims edges leaving the neighborhood). */
	dimmed?: boolean
	/**
	 * Synthetic structural relation (no traffic): a dashed "fronts this database"
	 * edge from the Hyperdrive node to its matched PlanetScale node.
	 */
	relation?: "hyperdrive-origin"
	[key: string]: unknown
}

/** Use the same sampling correction as the card. Window totals change with the time picker. */
export const edgeRate = (data: ServiceEdgeData | undefined): number =>
	data === undefined || data.relation !== undefined
		? 0
		: Num.ReducerMax.combine(0, data.hasSampling ? data.estimatedCallsPerSecond : data.callsPerSecond)

export const DB_NODE_PREFIX = "db:"
const EDGE_ID_PREFIX = "edge:"

const encodeIdComponent = (raw: string): string => encodeURIComponent(raw)

export const dbNodeId = (system: string, namespace: string) =>
	`${DB_NODE_PREFIX}${encodeIdComponent(system)}:${encodeIdComponent(namespace)}`
export const edgeIdFor = (source: string, target: string) =>
	`${EDGE_ID_PREFIX}${encodeIdComponent(source)}:${encodeIdComponent(target)}`

/** Synthetic node id prefix for a collapsed namespace's aggregate node. */
export const NS_AGGREGATE_PREFIX = "nsagg:"
export const nsAggregateId = (namespace: string) => `${NS_AGGREGATE_PREFIX}${encodeIdComponent(namespace)}`
export const isNsAggregateId = (id: string) => Str.startsWith(NS_AGGREGATE_PREFIX)(id)

/**
 * Inverse of {@link dbNodeId}. Both components are URI-encoded, so the first
 * `:` after the prefix is the separator. Legacy single-component ids (from a
 * stale layout snapshot) decode with `dbNamespace: ""` — the generic node.
 */
export const parseDbNodeId = (id: string): { dbSystem: string; dbNamespace: string } => {
	const rest = Str.slice(DB_NODE_PREFIX.length)(id)
	return Option.match(Str.indexOf(":")(rest), {
		onNone: () => ({ dbSystem: decodeURIComponent(rest), dbNamespace: "" }),
		onSome: (sep) => ({
			dbSystem: decodeURIComponent(Str.slice(0, sep)(rest)),
			dbNamespace: decodeURIComponent(Str.slice(Num.increment(sep))(rest)),
		}),
	})
}

export const DEFAULT_LAYOUT_CONFIG = {
	nodeWidth: 224,
	// A service card with its identity line; the layout spaces nodes by this, not the measured card.
	nodeHeight: 112,
	layerGapX: 380,
	nodeGapY: 40,
	componentGapY: 60,
	disconnectedGapX: 40,
	disconnectedMarginY: 50,
} as const

export type LayoutConfig = {
	[K in keyof typeof DEFAULT_LAYOUT_CONFIG]: number
}

// Namespace-cluster spacing. These only set the DEFAULT spacing so the dotted
// boxes (whose geometry is recomputed in the view from live node positions)
// have breathing room — they are not the box geometry itself.
export const NS_PADDING_X = 28
export const NS_PADDING_Y = 24
export const NS_LABEL_HEIGHT = 28
const NS_CLUSTER_GAP = 80

function deriveServiceList(
	edges: ReadonlyArray<ServiceMapEdgeRow>,
	serviceOverviews: ReadonlyArray<ServiceMapOverviewRow>,
): string[] {
	const services = new Set<string>()
	for (const edge of edges) {
		services.add(edge.sourceService)
		services.add(edge.targetService)
	}
	for (const svc of serviceOverviews) {
		services.add(svc.serviceName)
	}
	return Array.from(services).sort()
}

export type AggregatedOverview<T> = T & { readonly hasMultipleEnvironments?: true }

/**
 * One row per service across its environment rows ("All environments" yields several).
 * Rates sum; error rate and p50 are throughput-weighted; p95 takes the worst row.
 */
export function aggregateServiceOverviews<T extends ServiceMapOverviewRow & { p95LatencyMs?: number }>(
	rows: ReadonlyArray<T>,
): Map<string, AggregatedOverview<T>> {
	const groups = new Map<string, T[]>()
	for (const row of rows) {
		const group = groups.get(row.serviceName)
		if (group) group.push(row)
		else groups.set(row.serviceName, [row])
	}
	const out = new Map<string, AggregatedOverview<T>>()
	for (const [name, group] of groups) {
		if (!Arr.isReadonlyArrayNonEmpty(group)) continue
		const top = Arr.reduce(group, Arr.headNonEmpty(group), (a, b) =>
			b.throughput > a.throughput ? b : a,
		)
		if (group.length === 1) {
			out.set(name, top)
			continue
		}
		const throughput = Arr.reduce(group, 0, (sum, r) => Num.sum(sum, r.throughput))
		const weighted = (pick: (r: T) => number) =>
			throughput > 0
				? Num.divideUnsafe(
						Arr.reduce(group, 0, (sum, r) => Num.sum(sum, Num.multiply(pick(r), r.throughput))),
						throughput,
					)
				: pick(top)
		const p95s = Arr.flatMap(group, (r) => (r.p95LatencyMs === undefined ? [] : [r.p95LatencyMs]))
		const merged: T = {
			...top,
			throughput,
			tracedThroughput: Arr.reduce(group, 0, (sum, r) => Num.sum(sum, r.tracedThroughput)),
			hasSampling: Arr.some(group, (r) => r.hasSampling),
			samplingWeight: Num.ReducerMax.combineAll(Arr.map(group, (r) => r.samplingWeight)),
			errorRate: weighted((r) => r.errorRate),
			p50LatencyMs: weighted((r) => r.p50LatencyMs),
		}
		if (p95s.length > 0) merged.p95LatencyMs = Num.ReducerMax.combineAll(p95s)
		out.set(name, { ...merged, hasMultipleEnvironments: true })
	}
	return out
}

export interface BuildFlowElementsInput {
	edges: ReadonlyArray<ServiceMapEdgeRow>
	dbEdges?: ReadonlyArray<ServiceMapDbEdgeRow>
	serviceOverviews: ReadonlyArray<ServiceMapOverviewRow>
	durationSeconds: number
	serviceWorkloads?: ReadonlyArray<ServiceMapWorkloadRow>
	/** service.name → the short name of the platform resource it runs as. */
	serviceRunsOn?: ReadonlyMap<string, string>
	platforms?: ReadonlyMap<string, ServicePlatform>
	runtimes?: ReadonlyMap<string, string>
	identities?: ReadonlyMap<string, ServiceIdentity>
	/** Cloudflare direct-integration Worker analytics (instrumented-Worker overlay). */
	cloudflareServices?: ReadonlyArray<ServiceMapCloudflareRow>
	/** service.name → faas.name, so a `cloudflare-worker/{script}` can match its instrumented node. */
	faasNames?: Map<string, string>
	/** PlanetScale inventory: lowercased database name → identity + branches. */
	planetscaleDatabases?: Map<
		string,
		{
			name: string
			kind: string
			branchCount: number
			branches: ReadonlyArray<{ name: string; production: boolean; ready: boolean }>
		}
	>
	/** PlanetScale scraped-metric rollups, one per database. */
	planetscaleStats?: PlanetScaleDatabaseStat[]
	/** Cloudflare Hyperdrive config inventory (resolves the collapsed Hyperdrive node's origins). */
	hyperdriveConfigs?: ReadonlyArray<HyperdriveConfigInput>
}

/**
 * Build ReactFlow nodes and edges from service map data.
 *
 * Service-to-service edges become application nodes; service-to-db edges
 * (one per `db.system`) become database nodes that share the layout pipeline,
 * so the existing barycenter pass naturally pushes them to the rightmost layer.
 */
export function buildFlowElements({
	edges,
	dbEdges = [],
	serviceOverviews,
	durationSeconds,
	serviceWorkloads = [],
	serviceRunsOn,
	platforms,
	runtimes,
	identities,
	cloudflareServices = [],
	faasNames,
	planetscaleDatabases,
	planetscaleStats = [],
	hyperdriveConfigs = [],
}: BuildFlowElementsInput): { nodes: Node<ServiceNodeData>[]; edges: Edge<ServiceEdgeData>[] } {
	const services = deriveServiceList(edges, serviceOverviews)

	const overviewMap = aggregateServiceOverviews(serviceOverviews)

	// Aggregate per-service infra rollup. Pod / workload counts are summed
	// across all (workloadKind, workloadName, namespace, cluster) rows that map
	// to the same serviceName — a service can run as multiple workloads (e.g.
	// canary + stable) so we don't deduplicate.
	const infraMap = new Map<string, ServiceNodeInfra>()
	for (const wl of serviceWorkloads) {
		const existing = infraMap.get(wl.serviceName) ?? { podCount: 0, workloadCount: 0 }
		existing.podCount = Num.sum(existing.podCount, wl.podCount)
		existing.workloadCount = Num.increment(existing.workloadCount)
		infraMap.set(wl.serviceName, existing)
	}

	// Database identity is (db.system, db.namespace); namespace-less edges share
	// a generic per-system node. Latency is weighted by call count.
	const dbAgg = new Map<
		string,
		{
			dbSystem: string
			dbNamespace: string
			callCount: number
			estimatedCallCount: number
			errorCount: number
			durationSumMs: number
			maxLatencyMs: number
			p95LatencyMs: number
			hasSampling: boolean
			samplingWeight: number
		}
	>()
	for (const e of dbEdges) {
		if (!e.dbSystem) continue
		const nodeId = dbNodeId(e.dbSystem, e.dbNamespace)
		const existing = dbAgg.get(nodeId) ?? {
			dbSystem: e.dbSystem,
			dbNamespace: e.dbNamespace,
			callCount: 0,
			estimatedCallCount: 0,
			errorCount: 0,
			durationSumMs: 0,
			maxLatencyMs: 0,
			p95LatencyMs: 0,
			hasSampling: false,
			samplingWeight: 1,
		}
		existing.callCount = Num.sum(existing.callCount, e.callCount)
		existing.estimatedCallCount = Num.sum(existing.estimatedCallCount, e.estimatedCallCount)
		existing.errorCount = Num.sum(existing.errorCount, e.errorCount)
		existing.durationSumMs = Num.sum(existing.durationSumMs, Num.multiply(e.avgDurationMs, e.callCount))
		existing.maxLatencyMs = Num.ReducerMax.combine(existing.maxLatencyMs, e.maxDurationMs)
		// The WORST CALLER's p95, not the node's true p95 — merging the callers'
		// t-digests is a server-side operation and this is a client-side fold. It is
		// an upper bound on the real figure and is itself a p95, so it stays the same
		// KIND of number; the exact node-level p95, merged across every caller, is
		// what the detail panel shows when you open the node. Most database nodes
		// have one or two callers, where the two coincide.
		existing.p95LatencyMs = Num.ReducerMax.combine(existing.p95LatencyMs, e.p95DurationMs)
		// One sampled caller makes the node's number an estimate. The weight shown
		// is the heaviest contributing edge's, which is what the "~" prefix means.
		existing.hasSampling = existing.hasSampling || e.hasSampling
		existing.samplingWeight = Num.ReducerMax.combine(existing.samplingWeight, e.samplingWeight)
		dbAgg.set(nodeId, existing)
	}

	const safeDuration = Num.ReducerMax.combine(durationSeconds, 1)

	const flowNodes: Node<ServiceNodeData>[] = Arr.map(services, (service) => {
		const overview = overviewMap.get(service)
		const infra = infraMap.get(service)
		return {
			id: service,
			type: "serviceNode",
			position: { x: 0, y: 0 }, // will be set by layout
			data: {
				label: service,
				kind: "service",
				throughput: overview?.throughput ?? 0,
				tracedThroughput: overview?.tracedThroughput ?? 0,
				hasSampling: overview?.hasSampling ?? false,
				samplingWeight: overview?.samplingWeight ?? 1,
				errorRate: overview?.errorRate ?? 0,
				avgLatencyMs: overview?.p50LatencyMs ?? 0,
				hasMultipleEnvironments: overview?.hasMultipleEnvironments === true,
				selected: false,
				infra,
				runsOn: serviceRunsOn?.get(service),
				platform: platforms?.get(service),
				runtime: runtimes?.get(service),
				identity: identities?.get(service),
				namespace: overview?.serviceNamespace || undefined,
			},
		}
	})

	// Inventory and scraped metrics decorate matching trace-derived DB nodes;
	// PlanetScale data never creates a node by itself.
	const planetscaleStatsByName = new Map(Arr.map(planetscaleStats, (s) => [Str.toLowerCase(s.database), s]))
	const PLANETSCALE_SYSTEMS = new Set(["mysql", "mariadb", "postgresql", "postgres"])
	const planetscaleFor = (dbSystem: string, dbNamespace: string): PlanetScaleNodeMetrics | undefined => {
		if (!planetscaleDatabases || dbNamespace === "") return undefined
		if (!PLANETSCALE_SYSTEMS.has(Str.toLowerCase(dbSystem))) return undefined
		const match = planetscaleDatabases.get(Str.toLowerCase(dbNamespace))
		if (!match) return undefined
		return {
			kind: match.kind,
			database: match.name,
			branchCount: match.branchCount,
			branches: match.branches,
			stats: planetscaleStatsByName.get(Str.toLowerCase(dbNamespace)),
		}
	}

	// Resolve Hyperdrive origins once and attach them only to collapsed proxy nodes.
	const hyperdriveInfo =
		hyperdriveConfigs.length > 0
			? matchHyperdriveConfigs(hyperdriveConfigs, planetscaleDatabases ?? new Map())
			: []

	for (const [nodeId, agg] of dbAgg) {
		const planetscale = planetscaleFor(agg.dbSystem, agg.dbNamespace)
		const hyperdrive =
			agg.dbNamespace === HYPERDRIVE_DB_NAMESPACE && hyperdriveInfo.length > 0
				? hyperdriveInfo
				: undefined
		flowNodes.push({
			id: nodeId,
			type: "serviceNode",
			position: { x: 0, y: 0 },
			data: {
				planetscale,
				hyperdrive,
				// Named databases show their identity; the generic node keeps the system;
				// Hyperdrive-fronted databases collapse to a single "Hyperdrive" node.
				label: resolveDbNodeStyle(agg.dbSystem, agg.dbNamespace).title,
				kind: "database",
				// Sample-weighted, like every service node beside it. This divided the
				// RAW count and hardcoded `hasSampling: false`, so at a sample rate of
				// 10 the node read 3k/s under a drill-down panel reading 30k/s off the
				// same edges — the panel had always used the estimate.
				throughput: Num.divideUnsafe(agg.estimatedCallCount, safeDuration),
				tracedThroughput: Num.divideUnsafe(agg.callCount, safeDuration),
				hasSampling: agg.hasSampling,
				samplingWeight: agg.samplingWeight,
				errorRate: agg.callCount > 0 ? Num.divideUnsafe(agg.errorCount, agg.callCount) : 0,
				avgLatencyMs: agg.callCount > 0 ? Num.divideUnsafe(agg.durationSumMs, agg.callCount) : 0,
				// Both, because they answer different questions and because the p95 is
				// unavailable for windows sealed before migration 0022 — the card falls
				// back to the max and relabels itself rather than showing one as the
				// other. `p95LatencyMs` means the same thing on a service node (a real
				// merged tDigest, there off `serviceOverview`).
				maxLatencyMs: agg.maxLatencyMs,
				p95LatencyMs: agg.p95LatencyMs > 0 ? agg.p95LatencyMs : undefined,
				selected: false,
				dbSystem: agg.dbSystem,
				dbNamespace: agg.dbNamespace,
			},
		})
	}

	// Direct analytics decorate matching instrumented Workers; unmatched scripts
	// do not create service-map nodes.
	const nodeById = new Map(Arr.map(flowNodes, (n) => [n.id, n]))
	const serviceNameSet = new Set(services)
	const scriptToInstrumented = new Map<string, string>()
	if (faasNames) {
		for (const [serviceName, faasName] of faasNames) {
			if (faasName) scriptToInstrumented.set(faasName, serviceName)
		}
	}
	const matchInstrumented = (script: string): string | undefined =>
		serviceNameSet.has(script) ? script : scriptToInstrumented.get(script)

	for (const cf of cloudflareServices) {
		const matchedService = matchInstrumented(cf.displayName)
		const overlayTarget = matchedService ? nodeById.get(matchedService) : undefined
		if (!overlayTarget) continue
		overlayTarget.data.cloudflare = {
			kind: cf.kind,
			requests: cf.requests,
			errorRate: cf.errorRate,
			latencyP99Ms: cf.latencyP99Ms,
			cpuP99Ms: cf.cpuP99Ms,
		}
	}

	const flowEdges: Edge<ServiceEdgeData>[] = Arr.map(edges, (edge) => ({
		id: edgeIdFor(edge.sourceService, edge.targetService),
		source: edge.sourceService,
		target: edge.targetService,
		type: "serviceEdge",
		data: {
			callCount: edge.callCount,
			callsPerSecond: Num.divideUnsafe(edge.callCount, safeDuration),
			estimatedCallsPerSecond: Num.divideUnsafe(edge.estimatedCallCount, safeDuration),
			errorCount: edge.errorCount,
			errorRate: edge.errorRate,
			avgDurationMs: edge.avgDurationMs,
			maxDurationMs: edge.maxDurationMs,
			hasSampling: edge.hasSampling,
		},
	}))

	for (const e of dbEdges) {
		if (!e.dbSystem || !e.sourceService) continue
		flowEdges.push({
			id: edgeIdFor(e.sourceService, dbNodeId(e.dbSystem, e.dbNamespace)),
			source: e.sourceService,
			target: dbNodeId(e.dbSystem, e.dbNamespace),
			type: "serviceEdge",
			data: {
				callCount: e.callCount,
				callsPerSecond: Num.divideUnsafe(e.callCount, safeDuration),
				estimatedCallsPerSecond: Num.divideUnsafe(e.estimatedCallCount, safeDuration),
				errorCount: e.errorCount,
				errorRate: e.errorRate,
				avgDurationMs: e.avgDurationMs,
				maxDurationMs: e.maxDurationMs,
				hasSampling: e.hasSampling,
			},
		})
	}

	// Synthetic dashed "fronts this database" edges: a Hyperdrive node connects to
	// each PlanetScale node its matched configs resolve to — purely structural
	// (zero traffic), and only when BOTH nodes already exist on the map.
	if (Arr.some(hyperdriveInfo, (info) => info.matched !== undefined)) {
		const psNodeByName = new Map<string, string>()
		for (const [nodeId, agg] of dbAgg) {
			if (
				agg.dbNamespace !== "" &&
				agg.dbNamespace !== HYPERDRIVE_DB_NAMESPACE &&
				PLANETSCALE_SYSTEMS.has(Str.toLowerCase(agg.dbSystem))
			) {
				psNodeByName.set(Str.toLowerCase(agg.dbNamespace), nodeId)
			}
		}
		const seenOriginEdges = new Set<string>()
		for (const [nodeId, agg] of dbAgg) {
			if (agg.dbNamespace !== HYPERDRIVE_DB_NAMESPACE) continue
			for (const info of hyperdriveInfo) {
				if (info.matched === undefined) continue
				const target = psNodeByName.get(Str.toLowerCase(info.matched.name))
				if (target === undefined || target === nodeId) continue
				const edgeId = edgeIdFor(nodeId, target)
				if (seenOriginEdges.has(edgeId)) continue
				seenOriginEdges.add(edgeId)
				flowEdges.push({
					id: edgeId,
					source: nodeId,
					target,
					type: "serviceEdge",
					data: {
						callCount: 0,
						callsPerSecond: 0,
						estimatedCallsPerSecond: 0,
						errorCount: 0,
						errorRate: 0,
						avgDurationMs: 0,
						maxDurationMs: 0,
						hasSampling: false,
						relation: "hyperdrive-origin",
					},
				})
			}
		}
	}

	assignDbNamespaces(nodeById, flowEdges)
	return { nodes: flowNodes, edges: flowEdges }
}

/**
 * A database joins its callers' namespace when every traffic caller shares one non-empty
 * namespace. Structural Hyperdrive origin edges are not callers.
 */
function assignDbNamespaces(
	nodeById: ReadonlyMap<string, Node<ServiceNodeData>>,
	edges: ReadonlyArray<Edge<ServiceEdgeData>>,
): void {
	// Per database: its callers' shared namespace, or null once they disagree or one has none.
	const shared = new Map<string, string | null>()
	for (const edge of edges) {
		if (edge.data?.relation === "hyperdrive-origin") continue
		const target = nodeById.get(edge.target)
		if (target?.data.kind !== "database") continue
		const source = nodeById.get(edge.source)
		const ns = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(source), nodeNamespace))
		const prior = shared.get(edge.target)
		shared.set(edge.target, ns === undefined || (prior !== undefined && prior !== ns) ? null : ns)
	}
	for (const [id, ns] of shared) {
		const node = nodeById.get(id)
		if (node && ns !== null) node.data.namespace = ns
	}
}

/**
 * Find connected components using undirected BFS.
 * Returns arrays of node IDs grouped by component, sorted largest-first.
 */
function findConnectedComponents(nodes: Node<ServiceNodeData>[], edges: Edge<ServiceEdgeData>[]): string[][] {
	const undirected = new Map<string, string[]>()
	for (const n of nodes) {
		undirected.set(n.id, [])
	}
	for (const e of edges) {
		undirected.get(e.source)?.push(e.target)
		undirected.get(e.target)?.push(e.source)
	}

	const visited = new Set<string>()
	const components: string[][] = []

	for (const n of nodes) {
		if (visited.has(n.id)) continue
		const component: string[] = []
		const queue = [n.id]
		visited.add(n.id)
		let head = 0
		while (head < queue.length) {
			const current = queue[head]
			head = Num.increment(head)
			if (current === undefined) break
			component.push(current)
			for (const neighbor of undirected.get(current) ?? []) {
				if (!visited.has(neighbor)) {
					visited.add(neighbor)
					queue.push(neighbor)
				}
			}
		}
		components.push(component)
	}

	components.sort((a, b) => Num.subtract(b.length, a.length))
	return components
}

/**
 * Compute hierarchical layer assignments via BFS on the call graph.
 * Returns a map from node ID to { layer, indexInLayer, layerSize }.
 */
function computeLayers(
	nodes: Node<ServiceNodeData>[],
	edges: Edge<ServiceEdgeData>[],
	previous?: PreviousPositions,
): Map<string, { layer: number; indexInLayer: number; layerSize: number }> {
	const adjacency = new Map<string, string[]>()
	const reverseAdj = new Map<string, string[]>()
	const inDegree = new Map<string, number>()
	for (const n of nodes) {
		adjacency.set(n.id, [])
		reverseAdj.set(n.id, [])
		inDegree.set(n.id, 0)
	}
	for (const e of edges) {
		adjacency.get(e.source)?.push(e.target)
		reverseAdj.get(e.target)?.push(e.source)
		inDegree.set(e.target, Num.increment(inDegree.get(e.target) ?? 0))
	}

	// Alphabetical ordering makes equal graphs deterministic.
	let roots = Arr.map(
		Arr.filter(nodes, (n) => (inDegree.get(n.id) ?? 0) === 0),
		(n) => n.id,
	).sort()

	// If no roots (pure cycle), pick the node with lowest in-degree
	if (roots.length === 0) {
		const sorted = [...nodes].sort((a, b) => {
			const da = inDegree.get(a.id) ?? 0
			const db = inDegree.get(b.id) ?? 0
			return da !== db ? Num.subtract(da, db) : Str.localeCompare(b.id)(a.id)
		})
		roots = sorted[0] === undefined ? [] : [sorted[0].id]
	}

	const layerMap = new Map<string, number>()
	const queue: Array<{ id: string; layer: number }> = []
	for (const root of roots) {
		layerMap.set(root, 0)
		queue.push({ id: root, layer: 0 })
	}

	let head = 0
	while (head < queue.length) {
		const next = queue[head]
		head = Num.increment(head)
		if (next === undefined) break
		const { id, layer } = next
		for (const child of adjacency.get(id) ?? []) {
			if (!layerMap.has(child)) {
				layerMap.set(child, Num.increment(layer))
				queue.push({ id: child, layer: Num.increment(layer) })
			}
		}
	}

	// Keep malformed or disconnected remnants in a final layer.
	let maxDepth = 0
	for (const l of layerMap.values()) {
		if (l > maxDepth) maxDepth = l
	}
	for (const n of nodes) {
		if (!layerMap.has(n.id)) {
			layerMap.set(n.id, Num.increment(maxDepth))
		}
	}

	const layerGroups = new Map<number, string[]>()
	for (const [id, layer] of layerMap) {
		const group = layerGroups.get(layer)
		if (group) group.push(id)
		else layerGroups.set(layer, [id])
	}
	for (const group of layerGroups.values()) {
		group.sort()
	}

	// Barycenter ordering: sort nodes within each layer by the median position
	// of their neighbors in adjacent layers to minimize edge crossings
	const layerIndices = Array.from(layerGroups.keys()).sort((a, b) => Num.subtract(a, b))
	const positionOf = new Map<string, number>()

	function updatePositions() {
		for (const [, group] of layerGroups) {
			for (const [i, id] of group.entries()) {
				positionOf.set(id, i)
			}
		}
	}

	function barySort(layer: string[], getNeighbors: (id: string) => string[]) {
		const barycenters = new Map<string, number>()
		for (const [i, id] of layer.entries()) {
			const neighbors = getNeighbors(id)
			const positions = Arr.filter(
				Arr.map(neighbors, (n) => positionOf.get(n)),
				(p): p is number => p !== undefined,
			)

			if (positions.length === 0) {
				barycenters.set(id, i)
			} else {
				positions.sort((a, b) => Num.subtract(a, b))
				const mid = Math.floor(Num.divideUnsafe(positions.length, 2))
				const upper = positions[mid] ?? 0
				const median =
					Num.remainder(positions.length, 2) === 1
						? upper
						: Num.divideUnsafe(Num.sum(positions[Num.decrement(mid)] ?? upper, upper), 2)
				barycenters.set(id, median)
			}
		}
		layer.sort((a, b) => {
			const ba = barycenters.get(a) ?? 0
			const bb = barycenters.get(b) ?? 0
			return ba !== bb ? Num.subtract(ba, bb) : Str.localeCompare(b)(a)
		})
	}

	updatePositions()
	for (let sweep = 0; sweep < 2; sweep = Num.increment(sweep)) {
		// Left-to-right: order by neighbors in previous layer
		for (let li = 1; li < layerIndices.length; li = Num.increment(li)) {
			const layerIndex = layerIndices[li]
			const group = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(layerIndex), (layerIndex) => layerGroups.get(layerIndex)),
			)
			if (!group) continue
			barySort(group, (id) => reverseAdj.get(id) ?? [])
			updatePositions()
		}
		// Right-to-left: order by neighbors in next layer
		for (let li = Num.subtract(layerIndices.length, 2); li >= 0; li = Num.decrement(li)) {
			const layerIndex = layerIndices[li]
			const group = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(layerIndex), (layerIndex) => layerGroups.get(layerIndex)),
			)
			if (!group) continue
			barySort(group, (id) => adjacency.get(id) ?? [])
			updatePositions()
		}
	}

	// Anchor in-layer order to the layout already on screen. Barycenter order is
	// a function of the whole edge set, so adding or dropping one edge could
	// reshuffle a column and move every node in it. Nodes the previous layout
	// didn't have keep their barycenter position relative to the ones it did.
	if (previous) {
		for (const group of layerGroups.values()) {
			const priorY = new Map<string, number>()
			for (const id of group) {
				const at = previous.get(id)
				if (at) priorY.set(id, at.y)
			}
			if (priorY.size < 2) continue
			const baryIndex = new Map(Arr.map(group, (id, i) => [id, i]))
			// Known nodes sort by where they were; unknown ones interpolate from
			// their barycenter neighbours so they land in a sensible gap.
			const sortKey = (id: string): number => {
				const known = priorY.get(id)
				if (known !== undefined) return known
				const i = baryIndex.get(id) ?? 0
				for (let step = 1; step < group.length; step = Num.increment(step)) {
					const before = priorY.get(group[Num.subtract(i, step)] ?? "")
					if (before !== undefined) return Num.sum(before, 0.5)
					const after = priorY.get(group[Num.sum(i, step)] ?? "")
					if (after !== undefined) return Num.subtract(after, 0.5)
				}
				return 0
			}
			group.sort((a, b) =>
				sortKey(a) !== sortKey(b)
					? Num.subtract(sortKey(a), sortKey(b))
					: Num.subtract(baryIndex.get(a) ?? 0, baryIndex.get(b) ?? 0),
			)
		}
	}

	const result = new Map<string, { layer: number; indexInLayer: number; layerSize: number }>()
	for (const [layer, group] of layerGroups) {
		for (const [i, id] of group.entries()) {
			result.set(id, { layer, indexInLayer: i, layerSize: group.length })
		}
	}

	return result
}

/**
 * A stable key over the graph TOPOLOGY only (node id set + edge pairs), ignoring
 * metric values. Node positions depend solely on topology + layout config, so
 * callers memoize the (expensive) layout on this key — metric refreshes that
 * leave the shape unchanged don't trigger a re-layout.
 */
export function topologyKey(nodes: ReadonlyArray<Node>, edges: ReadonlyArray<Edge>): string {
	const nodeIds = Arr.map(nodes, (n) => n.id).sort()
	const edgePairs = Arr.map(edges, (e) => `${e.source}->${e.target}`).sort()
	return `${nodeIds.length}:${edgePairs.length}|${Arr.join(nodeIds, ",")}|${Arr.join(edgePairs, ",")}`
}

/**
 * Compute node positions using pure hierarchical layout, ignoring namespaces.
 * Positions are deterministic: same input always produces same output.
 */
/** A layout already on screen, used to keep a re-layout anchored to it. */
export type PreviousPositions = ReadonlyMap<string, { x: number; y: number }>

/** Median previous Y of the members a previous layout knew, or undefined. */
function priorCentroidY(ids: string[], previous: PreviousPositions): number | undefined {
	const ys: number[] = []
	for (const id of ids) {
		const at = previous.get(id)
		if (at) ys.push(at.y)
	}
	if (ys.length === 0) return undefined
	ys.sort((a, b) => Num.subtract(a, b))
	return ys[Math.floor(Num.divideUnsafe(ys.length, 2))]
}

export function computeFlatPositions(
	nodes: Node<ServiceNodeData>[],
	edges: Edge<ServiceEdgeData>[],
	config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
	previous?: PreviousPositions,
): Map<string, { x: number; y: number }> {
	if (nodes.length === 0) return new Map<string, { x: number; y: number }>()

	const {
		nodeWidth,
		nodeHeight,
		layerGapX,
		nodeGapY,
		componentGapY,
		disconnectedGapX,
		disconnectedMarginY,
	} = config
	const positions = new Map<string, { x: number; y: number }>()

	const components = findConnectedComponents(nodes, edges)

	// Separate true isolates (no edges at all) from connected components
	const edgeNodeIds = new Set<string>()
	for (const e of edges) {
		edgeNodeIds.add(e.source)
		edgeNodeIds.add(e.target)
	}

	const connectedComponents: string[][] = []
	const isolates: string[] = []
	for (const comp of components) {
		const [only] = comp
		if (comp.length === 1 && only !== undefined && !edgeNodeIds.has(only)) {
			isolates.push(only)
		} else {
			connectedComponents.push(comp)
		}
	}

	// Stack components in the vertical order they already had. `findConnectedComponents`
	// returns them in graph-traversal order, so a single added or dropped edge could
	// merge, split or re-rank components and slide every one of them up or down the
	// canvas. Components the previous layout didn't know keep their traversal order,
	// after the ones it did.
	if (previous) {
		const rank = new Map<string[], number>()
		for (const comp of connectedComponents) {
			rank.set(comp, priorCentroidY(comp, previous) ?? Number.POSITIVE_INFINITY)
		}
		const traversalOrder = new Map(Arr.map(connectedComponents, (c, i) => [c, i]))
		const rankOf = (c: string[]) => rank.get(c) ?? Number.POSITIVE_INFINITY
		const orderOf = (c: string[]) => traversalOrder.get(c) ?? 0
		connectedComponents.sort((a, b) =>
			rankOf(a) !== rankOf(b)
				? Num.subtract(rankOf(a), rankOf(b))
				: Num.subtract(orderOf(a), orderOf(b)),
		)
	}

	let currentYOffset = 0
	const nodeById = new Map(Arr.map(nodes, (n) => [n.id, n]))

	for (const component of connectedComponents) {
		const compNodes = Arr.flatMap(component, (id) => {
			const node = nodeById.get(id)
			return node ? [node] : []
		})
		const componentSet = new Set(component)
		const compEdges = Arr.filter(edges, (e) => componentSet.has(e.source) && componentSet.has(e.target))

		const layers = computeLayers(compNodes, compEdges, previous)

		let maxLayerSize = 0
		for (const { layerSize } of layers.values()) {
			maxLayerSize = Num.ReducerMax.combine(maxLayerSize, layerSize)
		}

		const cellHeight = Num.sum(nodeHeight, nodeGapY)
		const componentHeight = Num.multiply(maxLayerSize, cellHeight)

		for (const [id, assignment] of layers) {
			const x = Num.multiply(assignment.layer, layerGapX)
			const layerHeight = Num.multiply(assignment.layerSize, cellHeight)
			const layerOffsetY = Num.divideUnsafe(Num.subtract(componentHeight, layerHeight), 2)
			const y = Num.sum(
				Num.sum(currentYOffset, layerOffsetY),
				Num.multiply(assignment.indexInLayer, cellHeight),
			)
			positions.set(id, { x, y })
		}

		currentYOffset = Num.sum(currentYOffset, Num.sum(componentHeight, componentGapY))
	}

	// Place isolates in a horizontal row below the connected graph
	if (isolates.length > 0) {
		const rowY = Num.sum(currentYOffset, disconnectedMarginY)
		const totalWidth = Num.sum(
			Num.multiply(isolates.length, nodeWidth),
			Num.multiply(Num.decrement(isolates.length), disconnectedGapX),
		)

		let minX = Infinity
		let maxX = -Infinity
		for (const { x } of positions.values()) {
			minX = Num.ReducerMin.combine(minX, x)
			maxX = Num.ReducerMax.combine(maxX, Num.sum(x, nodeWidth))
		}
		const graphCenterX = positions.size > 0 ? Num.divideUnsafe(Num.sum(minX, maxX), 2) : 0
		const startX = Num.subtract(graphCenterX, Num.divideUnsafe(totalWidth, 2))

		for (const [i, isolate] of isolates.entries()) {
			positions.set(isolate, {
				x: Num.sum(startX, Num.multiply(i, Num.sum(nodeWidth, disconnectedGapX))),
				y: rowY,
			})
		}
	}

	return positions
}

/** A service's or database's namespace (a database has one when all its callers share it). */
export function nodeNamespace(node: Node<ServiceNodeData>): string | undefined {
	if (node.data.kind !== "service" && node.data.kind !== "database") return undefined
	const ns = node.data.namespace
	return ns && ns.length > 0 ? ns : undefined
}

/**
 * Uses global call-depth columns with disjoint namespace lanes, keeping
 * cross-namespace edges left-to-right. Falls back to the flat layout when no
 * service has a namespace.
 */
export function computeNodePositions(
	nodes: Node<ServiceNodeData>[],
	edges: Edge<ServiceEdgeData>[],
	config: LayoutConfig = DEFAULT_LAYOUT_CONFIG,
	previous?: PreviousPositions,
): Map<string, { x: number; y: number }> {
	if (nodes.length === 0) return new Map<string, { x: number; y: number }>()

	const hasNamespaces = Arr.some(nodes, (n) => nodeNamespace(n) !== undefined)
	if (!hasNamespaces) return computeFlatPositions(nodes, edges, config, previous)

	const { nodeHeight, layerGapX, nodeGapY } = config
	const cellHeight = Num.sum(nodeHeight, nodeGapY)

	// One global layering over the WHOLE graph → shared column (x) per node, plus a
	// crossing-minimized within-column order (indexInLayer) we reuse inside lanes.
	const layers = computeLayers(nodes, edges, previous)

	// Partition into one lane per namespace + an ungrouped lane (namespace-less
	// services and databases called from outside one namespace).
	const lanes = new Map<string, Node<ServiceNodeData>[]>()
	const ungrouped: Node<ServiceNodeData>[] = []
	for (const node of nodes) {
		const ns = nodeNamespace(node)
		if (ns === undefined) {
			ungrouped.push(node)
			continue
		}
		const lane = lanes.get(ns)
		if (lane) lane.push(node)
		else lanes.set(ns, [node])
	}

	const positions = new Map<string, { x: number; y: number }>()

	// Place one lane's nodes at global columns, stacking same-column nodes
	// vertically (centered within the lane) and ordering them by the global
	// barycenter index to keep crossings down. Returns the lane's pixel height.
	const placeLane = (laneNodes: Node<ServiceNodeData>[], top: number): number => {
		const byColumn = new Map<number, Node<ServiceNodeData>[]>()
		for (const node of laneNodes) {
			const col = layers.get(node.id)?.layer ?? 0
			const group = byColumn.get(col)
			if (group) group.push(node)
			else byColumn.set(col, [node])
		}
		let maxColumnCount = 0
		for (const group of byColumn.values()) {
			group.sort((a, b) =>
				Num.subtract(layers.get(a.id)?.indexInLayer ?? 0, layers.get(b.id)?.indexInLayer ?? 0),
			)
			maxColumnCount = Num.ReducerMax.combine(maxColumnCount, group.length)
		}
		const laneHeight = Num.multiply(Num.ReducerMax.combine(1, maxColumnCount), cellHeight)
		for (const [col, group] of byColumn) {
			const columnOffset = Num.divideUnsafe(
				Num.subtract(laneHeight, Num.multiply(group.length, cellHeight)),
				2,
			)
			Arr.forEach(group, (node, i) => {
				positions.set(node.id, {
					x: Num.sum(NS_PADDING_X, Num.multiply(col, layerGapX)),
					y: Num.sum(Num.sum(top, columnOffset), Num.multiply(i, cellHeight)),
				})
			})
		}
		return laneHeight
	}

	// Lanes are alphabetical by default; with a previous layout, keep them in the
	// vertical order the user last saw so a renamed or newly-appearing namespace
	// doesn't push every other lane down the canvas.
	const laneOrder = Array.from(lanes.keys()).sort()
	if (previous) {
		const rank = new Map<string, number>()
		for (const [ns, laneNodes] of lanes) {
			rank.set(
				ns,
				priorCentroidY(
					Arr.map(laneNodes, (n) => n.id),
					previous,
				) ?? Number.POSITIVE_INFINITY,
			)
		}
		const rankOf = (ns: string) => rank.get(ns) ?? Number.POSITIVE_INFINITY
		laneOrder.sort((a, b) =>
			rankOf(a) !== rankOf(b) ? Num.subtract(rankOf(a), rankOf(b)) : Str.localeCompare(b)(a),
		)
	}

	let yOffset = 0
	for (const ns of laneOrder) {
		const laneNodes = lanes.get(ns)
		if (!laneNodes) continue
		const laneTop = Num.sum(Num.sum(yOffset, NS_LABEL_HEIGHT), NS_PADDING_Y)
		const laneHeight = placeLane(laneNodes, laneTop)
		yOffset = Num.sum(Num.sum(Num.sum(laneTop, laneHeight), NS_PADDING_Y), NS_CLUSTER_GAP)
	}

	// Ungrouped (namespace-less services and databases) below all lanes, no box.
	if (ungrouped.length > 0) {
		placeLane(ungrouped, Num.sum(yOffset, NS_CLUSTER_GAP))
	}

	return positions
}
