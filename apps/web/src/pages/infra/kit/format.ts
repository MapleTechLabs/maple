import * as DateTime from "effect/DateTime"
import * as Num from "effect/Number"
import { EMPTY_VALUE, formatBytes } from "@maple/ui/lib/format"
import { ANY_SERIES, type ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { type UtilizationLevel, utilizationLevel } from "@maple/ui/lib/utilization"

// Generic number/byte/percent formatting lives in `@maple/ui/lib/format`; only
// infra-specific status policy stays here.

/**
 * Collector freshness, which is all a metrics window can honestly report.
 *
 * `ended` is deliberately not "down": a series that stops mid-window means the
 * resource stopped reporting, and for a pod on an autoscaled fleet that is
 * almost always a normal termination: scale-in, a rollout, a replaced Fargate
 * task. Calling that an error painted the expected case red. A real down state
 * needs an expectation signal (`k8s.pod.phase`, or a workload's available vs
 * desired replicas), and belongs beside these rather than instead of them.
 */
export type HostStatus = "active" | "idle" | "ended"
export type SeverityLevel = UtilizationLevel

/** Utilization fraction → tone; the shared thresholds in `@maple/ui/lib/utilization`. */
export const severityLevel: (fraction: number) => SeverityLevel = utilizationLevel

const SCRAPE_INTERVAL_MS = 30_000

export function deriveHostStatus(
	lastSeenIso: string,
	reference: number | string = DateTime.nowUnsafe().epochMilliseconds,
): HostStatus {
	const lastSeen = toEpochMs(lastSeenIso)
	if (!Number.isFinite(lastSeen)) return "ended"
	const referenceMs = typeof reference === "number" ? reference : toEpochMs(reference)
	const ref = Number.isFinite(referenceMs) ? referenceMs : DateTime.nowUnsafe().epochMilliseconds
	const age = Num.subtract(ref, lastSeen)
	if (age < Num.multiply(SCRAPE_INTERVAL_MS, 2)) return "active"
	if (age < Num.multiply(SCRAPE_INTERVAL_MS, 10)) return "idle"
	return "ended"
}

/** Whole-number percent of a 0-1 fraction; table cells want "7%", not formatPercent's "7.2%". */
export const formatWholePercent = (fraction: number) =>
	Number.isFinite(fraction) ? `${Num.round(Num.multiply(fraction, 100), 0)}%` : EMPTY_VALUE

/**
 * A utilization column: one decimal under 10% with no trailing zero, whole numbers above,
 * so a column reads "0.8%", "1.7%", "6%", "20%" on one rule.
 */
export const formatUtilizationPercent = (fraction: number): string => {
	if (!Number.isFinite(fraction)) return EMPTY_VALUE
	const pct = Num.multiply(Num.ReducerMax.combine(fraction, 0), 100)
	if (pct > 0 && pct < 0.1) return "<0.1%"
	const rounded = Number(pct.toFixed(1))
	return rounded >= 10 ? `${Num.round(pct, 0)}%` : `${rounded}%`
}

/** CPU in cores without trailing zeros: 0.004, 0.42, 1.5, 12.35. */
export const formatCores = (cores: number): string =>
	Number.isFinite(cores) ? String(Number(cores.toFixed(cores < 1 ? 3 : 2))) : EMPTY_VALUE

/**
 * A node's usage / allocatable fraction, or NaN when allocatable was not collected
 * (the API sends 0 for both), so meters and percents render a dash instead of 0%.
 */
export const capacityFraction = (utilization: number, allocatable: number) =>
	allocatable > 0 ? utilization : Number.NaN

/** "0.42 / 3.92 cores"; usage alone when allocatable was not collected. */
export const formatCoresOfAllocatable = (usage: number, allocatable: number) =>
	allocatable > 0
		? `${formatCores(usage)} / ${formatCores(allocatable)} cores`
		: `${formatCores(usage)} cores`

/** "3.1 GB / 15.6 GB"; usage alone when allocatable was not collected. */
export const formatBytesOfAllocatable = (usage: number, allocatable: number) =>
	allocatable > 0 ? `${formatBytes(usage)} / ${formatBytes(allocatable)}` : formatBytes(usage)

/**
 * "7.52 / 8 cores" beside a CPU percent: the busy share of the host's logical CPUs. Undefined when the
 * host sent no `system.cpu.logical.count` (0, or absent from an older API image's response), since the
 * share alone says nothing about cores.
 */
export const formatBusyCores = (busyFraction: number, cores = 0): string | undefined =>
	cores > 0 && Number.isFinite(busyFraction)
		? formatCoresOfAllocatable(Num.multiply(busyFraction, cores), cores)
		: undefined

/**
 * "12.9 GB / 35.4 GB" beside a memory or disk percent; undefined when no used bytes were sent (0 or absent).
 */
export const formatBytesUsedOfTotal = (usedBytes = 0, totalBytes = 0): string | undefined =>
	usedBytes > 0 ? formatBytesOfAllocatable(usedBytes, totalBytes) : undefined

/** "0.39 / 2.1 cores" beside a CPU-of-limit percent; the cores alone without a limit, undefined with no usage. */
export const formatCoresUsedOfLimit = (usedCores = 0, limitCores = 0): string | undefined =>
	usedCores > 0 ? formatCoresOfAllocatable(usedCores, limitCores) : undefined

/**
 * The figure beside a share of a limit or request: share × limit over the limit, so it reads as exactly the
 * percent it sits beside even when the usage came from other samples (a pod name in two clusters). Without a
 * limit, the usage alone.
 */
export const formatShareOfLimit = (
	share: number,
	limit: number | undefined,
	format: (used: number, limit: number) => string | undefined,
	usage = 0,
): string | undefined =>
	limit !== undefined && limit > 0 && Number.isFinite(share)
		? format(Num.multiply(share, limit), limit)
		: format(usage, 0)

/** A chart's divisor in cores or bytes, as every series' total; none when the divisor was not derived (0). */
export const absoluteOf = (unit: ChartAbsolute["unit"], total = 0): ChartAbsolute | undefined =>
	total > 0 ? { unit, totals: { [ANY_SERIES]: total } } : undefined

type PodDivisors = Readonly<{
	cpuLimitCores?: number | undefined
	cpuRequestCores?: number | undefined
	memoryLimitBytes?: number | undefined
	memoryRequestBytes?: number | undefined
}>

/** What a pod chart's share is of: its limit or request, in cores or bytes; none for usage or an unknown divisor. */
export const podAbsolute = (
	metric: "cpu_usage" | "cpu_limit" | "cpu_request" | "memory_limit" | "memory_request",
	summary: PodDivisors | null | undefined,
): ChartAbsolute | undefined => {
	switch (metric) {
		case "cpu_usage":
			return undefined
		case "cpu_limit":
			return absoluteOf("cores", summary?.cpuLimitCores)
		case "cpu_request":
			return absoluteOf("cores", summary?.cpuRequestCores)
		case "memory_limit":
			return absoluteOf("bytes", summary?.memoryLimitBytes)
		case "memory_request":
			return absoluteOf("bytes", summary?.memoryRequestBytes)
	}
}

/** "0.39 / 2 cores" and "1.2 GB / 2 GB" under a pod's share cards: the share of what it divides by. */
export const podShareFigures = (
	summary: PodDivisors &
		Readonly<{
			cpuLimitPct: number
			cpuRequestPct: number
			memoryLimitPct: number
			memoryRequestPct: number
			cpuUsage: number
			memoryUsage?: number | undefined
		}>,
) => ({
	cpuLimit: formatShareOfLimit(
		summary.cpuLimitPct,
		summary.cpuLimitCores,
		formatCoresUsedOfLimit,
		summary.cpuUsage,
	),
	cpuRequest: formatShareOfLimit(
		summary.cpuRequestPct,
		summary.cpuRequestCores,
		formatCoresUsedOfLimit,
		summary.cpuUsage,
	),
	memoryLimit: formatShareOfLimit(
		summary.memoryLimitPct,
		summary.memoryLimitBytes,
		formatBytesUsedOfTotal,
		summary.memoryUsage,
	),
	memoryRequest: formatShareOfLimit(
		summary.memoryRequestPct,
		summary.memoryRequestBytes,
		formatBytesUsedOfTotal,
		summary.memoryUsage,
	),
})
