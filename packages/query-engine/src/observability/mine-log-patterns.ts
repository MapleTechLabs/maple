import { Effect, Array as Arr } from "effect"
import type { ListLogsRow } from "../ch/pipe-rows"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { MineLogPatternsInput, LogPattern } from "./types"
import { type MaskingInstructionConfig, TemplateMiner, TemplateMinerConfig } from "../drain"
import { rowText } from "../row-text"

const DEFAULT_SAMPLE_SIZE = 10_000
const DEFAULT_LIMIT = 50

/** The only fields clustering reads — kept structural so any log row shape fits. */
export interface ClusterableLogRow {
	readonly body?: unknown
	readonly severityText?: unknown
	readonly serviceName?: unknown
}

/**
 * Maple's Drain masks; a template shows each as `<maskWith>`. Order matters: IPs and UUIDs first,
 * then generic numbers, so a UUID isn't masked by the numeric token.
 */
export const LOG_TEMPLATE_MASKS: ReadonlyArray<MaskingInstructionConfig> = [
	{ pattern: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", maskWith: "uuid" },
	{ pattern: "(?<!\\d)\\d+\\.\\d+\\.\\d+\\.\\d+", maskWith: "ip" },
	{ pattern: "0x[0-9a-fA-F]+", maskWith: "hex" },
	{
		pattern: "(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}",
		maskWith: "email",
	},
]

/** A Drain miner with Maple's masking: every pattern tool clusters with the same rules. */
export const makeLogTemplateMiner = (): TemplateMiner => {
	const config = new TemplateMinerConfig()
	config.maskingInstructions = [...LOG_TEMPLATE_MASKS]
	return new TemplateMiner(config)
}

/**
 * Cluster log bodies into Drain templates, ranked by frequency.
 *
 * Pure and transport-agnostic on purpose: the rows may come from the warehouse
 * executor (local mode) or from `POST /v2/logs/search` (remote mode), and both
 * must produce byte-identical patterns. Keeping one implementation is the
 * point — two copies of a clustering heuristic drift silently.
 */
export const clusterLogPatterns = (
	rows: ReadonlyArray<ClusterableLogRow>,
	limit: number = DEFAULT_LIMIT,
): { patterns: LogPattern[]; clusterCount: number } => {
	const miner = makeLogTemplateMiner()
	const clusters = new Map<
		number,
		{
			template: string
			count: number
			sample: string
			severityCounts: Map<string, number>
			serviceCounts: Map<string, number>
		}
	>()

	for (const row of rows) {
		const body = rowText(row.body)
		if (body.length === 0) continue

		const mined = miner.addLogMessage(body)
		const existing = clusters.get(mined.clusterId)
		if (existing) {
			existing.count += 1
			if (mined.changeType !== "none") {
				existing.template = mined.templateMined
			}
			incrementCount(existing.severityCounts, rowText(row.severityText, "UNKNOWN"))
			incrementCount(existing.serviceCounts, rowText(row.serviceName, "unknown"))
		} else {
			const severityCounts = new Map<string, number>()
			incrementCount(severityCounts, rowText(row.severityText, "UNKNOWN"))
			const serviceCounts = new Map<string, number>()
			incrementCount(serviceCounts, rowText(row.serviceName, "unknown"))
			clusters.set(mined.clusterId, {
				template: mined.templateMined,
				count: 1,
				sample: body,
				severityCounts,
				serviceCounts,
			})
		}
	}

	const patterns: LogPattern[] = Arr.map(Array.from(clusters.values()), (c) => ({
		template: c.template,
		count: c.count,
		sample: c.sample,
		severityCounts: mapToObject(c.severityCounts),
		serviceCounts: mapToObject(c.serviceCounts),
	}))
		.sort((a, b) => b.count - a.count)
		.slice(0, limit)

	return { patterns, clusterCount: clusters.size }
}

/**
 * Cluster log messages into Drain templates and return a ranked summary.
 *
 * Performance note: this samples up to `sampleSize` recent logs from the
 * configured time range / filters and feeds each body through the Drain
 * algorithm in-process. Memory is O(sample), not O(matched). Pair with a
 * narrow time range and selective filters for large data sets.
 */
export const mineLogPatterns = Effect.fn("Observability.mineLogPatterns")(function* (
	input: MineLogPatternsInput,
) {
	const executor = yield* WarehouseExecutor
	const sampleSize = input.sampleSize ?? DEFAULT_SAMPLE_SIZE
	const limit = input.limit ?? DEFAULT_LIMIT

	const optionalParams: Record<string, unknown> = {
		...(input.service && { service: input.service }),
		...(input.severity && { severity: input.severity }),
		...(input.search && { search: input.search }),
		...(input.traceId && { trace_id: input.traceId }),
	} satisfies Record<string, unknown>

	const result = yield* executor.query<ListLogsRow>(
		"list_logs",
		{
			start_time: input.timeRange.startTime,
			end_time: input.timeRange.endTime,
			limit: sampleSize,
			...optionalParams,
		},
		{ profile: "list" },
	)

	const { patterns, clusterCount } = clusterLogPatterns(result.data, limit)

	yield* Effect.annotateCurrentSpan("result.sampledCount", result.data.length)
	yield* Effect.annotateCurrentSpan("result.clusterCount", clusterCount)

	return {
		timeRange: input.timeRange,
		sampleSize,
		totalSampled: result.data.length,
		patterns,
	}
})

export const incrementCount = (m: Map<string, number>, key: string): void => {
	m.set(key, (m.get(key) ?? 0) + 1)
}

export const mapToObject = (m: Map<string, number>): Record<string, number> => {
	const obj: Record<string, number> = {}
	for (const [k, v] of m) obj[k] = v
	return obj
}
