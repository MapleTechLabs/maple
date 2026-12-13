import * as Num from "effect/Number"
import { summarizeSampling } from "@maple/query-client"
import { wireString } from "./effect-utils"

type ServiceExternalTargetType = "http" | "messaging" | "rpc"

export interface ServiceExternalEdge {
	sourceService: string
	targetType: ServiceExternalTargetType
	targetSystem: string
	targetName: string
	callCount: number
	estimatedCallCount: number
	errorCount: number
	errorRate: number
	avgDurationMs: number
	/** Slowest call in the window, not a percentile. */
	maxDurationMs: number
	/** Sample-weighted p95 in ms; 0 when the window has no rollup digest to merge. */
	p95DurationMs: number
	hasSampling: boolean
	samplingWeight: number
}

const knownTargetTypes: ReadonlySet<ServiceExternalTargetType> = new Set(["http", "messaging", "rpc"])

function coerceTargetType(value: unknown): ServiceExternalTargetType {
	return knownTargetTypes.has(value as ServiceExternalTargetType)
		? (value as ServiceExternalTargetType)
		: "http"
}

export function transformExternalEdge(
	row: Record<string, unknown>,
	durationSeconds: number,
): ServiceExternalEdge {
	const callCount = Number(row.callCount ?? 0)
	const errorCount = Number(row.errorCount ?? 0)
	const estimatedSpanCount = Number(row.estimatedSpanCount ?? 0)
	const sampling = summarizeSampling(estimatedSpanCount, callCount, durationSeconds)
	const estimatedCallCount = sampling.hasSampling ? Num.round(estimatedSpanCount, 0) : callCount
	return {
		sourceService: wireString(row.sourceService),
		targetType: coerceTargetType(row.targetType),
		targetSystem: wireString(row.targetSystem),
		targetName: wireString(row.targetName),
		callCount,
		estimatedCallCount,
		errorCount,
		errorRate: callCount > 0 ? Num.divideUnsafe(errorCount, callCount) : 0,
		avgDurationMs: Number(row.avgDurationMs ?? 0),
		maxDurationMs: Number(row.maxDurationMs ?? 0),
		p95DurationMs: Number(row.p95DurationMs ?? 0),
		hasSampling: sampling.hasSampling,
		samplingWeight: sampling.weight,
	}
}
