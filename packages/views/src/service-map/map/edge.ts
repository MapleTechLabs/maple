import { getDbNodeColor } from "../graph/service-map-db-style"
import {
	isDbNodeId,
	isNsAggregateId,
	NS_AGGREGATE_PREFIX,
	parseDbNodeId,
	type ServiceEdgeData,
} from "../graph/service-map-utils"
import { getServiceColor, getValueHue } from "@maple/ui/lib/colors"
import { getSmoothStepPath, Position } from "@xyflow/system"
import type { XY } from "../xyflow/geometry"
import { String as Str } from "effect"

// The service map's edges: filter-free SVG tubes.

export const endpointColor = (nodeId: string): string => {
	if (isDbNodeId(nodeId)) {
		const { dbSystem, dbNamespace } = parseDbNodeId(nodeId)
		return getDbNodeColor(dbSystem, dbNamespace)
	}
	if (isNsAggregateId(nodeId)) {
		const ns = decodeURIComponent(Str.slice(NS_AGGREGATE_PREFIX.length)(nodeId))
		return `oklch(0.66 0.12 ${getValueHue(ns) ?? 0})`
	}
	return getServiceColor(nodeId)
}

export const edgeStrokeWidth = (callCount: number): number =>
	callCount <= 0 ? 2 : Math.min(8, Math.max(2, 2 + Math.log10(callCount) * 2))

export const edgeIntensity = (callsPerSecond: number): number =>
	callsPerSecond <= 0 ? 0.15 : Math.min(1, 0.3 + 0.7 * (Math.log10(1 + callsPerSecond) / Math.log10(100)))

/** Geometry the particle canvas animates along: the path, colour and rate of one edge. */
export interface EdgeGeometry {
	readonly path: string
	readonly sourceColor: string
	readonly callsPerSecond: number
	readonly strokeWidth: number
}

export const edgeGeometry = (
	edge: { readonly source: string; readonly data: ServiceEdgeData | undefined },
	source: XY,
	target: XY,
): EdgeGeometry & { readonly labelX: number; readonly labelY: number } => {
	const [path, labelX, labelY] = getSmoothStepPath({
		sourceX: source.x,
		sourceY: source.y,
		targetX: target.x,
		targetY: target.y,
		sourcePosition: Position.Right,
		targetPosition: Position.Left,
		borderRadius: 12,
	})
	const dimmed = edge.data?.dimmed === true
	return {
		path,
		labelX,
		labelY,
		sourceColor: endpointColor(edge.source),
		callsPerSecond: dimmed ? 0 : (edge.data?.callsPerSecond ?? 0),
		strokeWidth: edgeStrokeWidth(edge.data?.callCount ?? 0),
	}
}
