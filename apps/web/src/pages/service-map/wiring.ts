import { SERVICE_EDGE_ROW_LIMIT } from "@maple/domain/query-engine"
import type { V2DeploymentDetail } from "@maple/domain/http/v2"
import { layoutKey, SourceGraph, type FlowNode, type FlowEdge } from "@maple/views/service-map/map/graph"
import {
	DB_NODE_PREFIX,
	edgeIdFor,
	isNsAggregateId,
	type EdgeWiring,
} from "@maple/views/service-map/graph/service-map-utils"
import { deploymentHref, releaseLabel } from "../../kit/deployment-links"
import { Array as Arr, Number as Num, String as Str } from "effect"
import { type Call, compareTopology } from "../../kit/deployment-topology"
import { deploymentEnvOf } from "./derive"
import type { MapInput } from "../../queries/service-map"
import type { TimeWindow } from "../../data/time-range"
import type { MapView } from "./messages"
import type { MapBundle } from "./data"

/** ReadTopology gives us the newest snapshot per stack, newest first. Only an explicit
 * resource mapping can link a card, even when a provider name matches a service. */
export const indexWiring = (deployments: readonly V2DeploymentDetail[], data: MapBundle) => {
	const result = compareTopology(
		deployments,
		data.edges,
		Arr.map(data.overview, (r) => r.serviceName),
	)
	// At the query limit, an absent pair may simply be quieter than the returned pairs.
	const atLimit = data.edges.length >= SERVICE_EDGE_ROW_LIMIT
	const comparison = {
		...result,
		idle: atLimit ? [] : result.idle,
		unverified: atLimit ? result.idle : [],
	}
	const services = new Map<
		string,
		{
			deployment: V2DeploymentDetail
			confirmed: number
			declaredOnly: number
			unverified: number
			observedOnly: number
		}
	>()
	for (const deployment of deployments) {
		for (const { service } of deployment.snapshot?.resources ?? []) {
			if (!service || services.has(service)) continue
			services.set(service, {
				deployment,
				confirmed: 0,
				declaredOnly: 0,
				unverified: 0,
				observedOnly: 0,
			})
		}
	}
	// The same connection appears on both endpoints, once per card.
	const count = (
		pairs: readonly Call[],
		field: "confirmed" | "declaredOnly" | "unverified" | "observedOnly",
	) => {
		for (const { sourceService, targetService } of pairs) {
			const source = services.get(sourceService)
			const target = services.get(targetService)
			if (source) source[field] = Num.increment(source[field])
			if (target && source !== target) target[field] = Num.increment(target[field])
		}
	}
	count(comparison.both, "confirmed")
	count(comparison.idle, "declaredOnly")
	count(comparison.unverified, "unverified")
	count(comparison.observedOnly, "observedOnly")
	return { deployments, comparison, services }
}

export type Wiring = ReturnType<typeof indexWiring>

// Keep the canvas bounded even when a snapshot describes thousands of unused bindings.
// The wiring dialog always has the complete comparison.
export const MAX_IDLE_EDGES = 200

/** Add direct declarations one hop from traced services. Never infer a namespace for
 * a service with no spans, or introduce a disconnected island of deployment resources. */
export const withWiring = (graph: SourceGraph, wiring: Wiring | "unavailable"): SourceGraph => {
	if (wiring === "unavailable")
		return new SourceGraph(graph.rawNodes, graph.flowEdges, graph.services, true)
	const { both, idle, observedOnly } = wiring.comparison
	const declared = ({ deployment, bindings }: (typeof both)[number]) => ({
		binding: Arr.join([...bindings], ", "),
		deployment: `${deployment.stack}/${deployment.stage}${deployment.release ? ` · ${releaseLabel(deployment.release)}` : ""}`,
		outcome: deployment.outcome,
		href: deploymentHref(deployment.id),
	})
	const observed = new Map<string, EdgeWiring>()
	for (const pair of both)
		observed.set(edgeIdFor(pair.sourceService, pair.targetService), {
			status: "confirmed",
			declaration: declared(pair),
		})
	for (const pair of observedOnly)
		observed.set(edgeIdFor(pair.sourceService, pair.targetService), { status: "observedOnly" })
	const edges: FlowEdge[] = Arr.map(graph.flowEdges, (edge) => {
		const match = observed.get(edge.id)
		return match && edge.data ? { ...edge, data: { ...edge.data, wiring: match } } : edge
	})
	const traced = new Set(graph.services)
	const quiet = new Set<string>()
	const reserved = (id: string) => Str.startsWith(DB_NODE_PREFIX)(id) || isNsAggregateId(id)
	for (const pair of idle) {
		const { sourceService: source, targetService: target } = pair
		if (reserved(source) || reserved(target)) continue
		const from = traced.has(source)
		const to = traced.has(target)
		if (!from && !to) continue
		if (!from) quiet.add(source)
		if (!to) quiet.add(target)
		edges.push({
			id: edgeIdFor(source, target),
			source,
			target,
			type: "serviceEdge",
			data: {
				wiring: { status: "declaredOnly", declaration: declared(pair) },
				callCount: 0,
				callsPerSecond: 0,
				estimatedCallsPerSecond: 0,
				errorCount: 0,
				errorRate: 0,
				avgDurationMs: 0,
				maxDurationMs: 0,
				hasSampling: false,
			},
		})
		if (edges.length >= Num.sum(graph.flowEdges.length, MAX_IDLE_EDGES)) break
	}
	const placeholders = Arr.map([...quiet], (id): FlowNode => ({
		id,
		type: "serviceNode",
		position: { x: 0, y: 0 },
		data: {
			kind: "service",
			label: id,
			declaredOnly: true,
			selected: false,
			throughput: 0,
			tracedThroughput: 0,
			hasSampling: false,
			samplingWeight: 1,
			errorRate: 0,
			avgLatencyMs: 0,
		},
	}))
	return new SourceGraph([...graph.rawNodes, ...placeholders], edges, [...graph.services, ...quiet].sort())
}

/** Only 2D draws declarations. Other views must not discard a focus that 2D can resolve. */
export const sourceForView = (
	graph: SourceGraph,
	wiring: Wiring | "unavailable" | null,
	scope: {
		view: typeof MapView.Type
		focusService?: string | undefined
		input: MapInput
		window: TimeWindow
		environment: string
		pinnedNamespace: string | null
	},
) => {
	const { view, focusService, input, window, environment, pinnedNamespace } = scope
	const checkFocus = view !== "2d" && focusService !== undefined && !graph.services.includes(focusService)
	const wired = wiring !== null && (view === "2d" || checkFocus) ? withWiring(graph, wiring) : graph
	const source = view === "2d" ? wired : graph
	const partial = wiring === "unavailable" || (checkFocus && wired.services.includes(focusService))
	// A retained bundle belongs to the previous route. Never carry its camera into a new scope.
	const current =
		input.startTime === window.startTime &&
		input.endTime === window.endTime &&
		input.deploymentEnv === deploymentEnvOf(environment)
	const key = current
		? Arr.join(
				[
					window.startTime,
					window.endTime,
					environment,
					pinnedNamespace ?? "",
					layoutKey(graph.rawNodes, graph.flowEdges),
				],
				"|",
			)
		: undefined
	return new SourceGraph(source.rawNodes, source.flowEdges, source.services, partial, key)
}
