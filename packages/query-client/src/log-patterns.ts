import { Number as Num, Array as Arr } from "effect"
import { LOG_TEMPLATE_MASKS, makeLogTemplateMiner } from "./drain"
import { rowText } from "./row-text"

const DEFAULT_LIMIT = 50

export interface LogPattern {
	readonly template: string
	readonly count: number
	readonly sample: string
	readonly severityCounts: Record<string, number>
	readonly serviceCounts: Record<string, number>
}

/** The only fields clustering reads — kept structural so any log row shape fits. */
export interface ClusterableLogRow {
	readonly body?: unknown
	readonly severityText?: unknown
	readonly serviceName?: unknown
}

export { LOG_TEMPLATE_MASKS, makeLogTemplateMiner }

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
			existing.count = Num.increment(existing.count)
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
		.sort((a, b) => Num.subtract(b.count, a.count))
		.slice(0, limit)

	return { patterns, clusterCount: clusters.size }
}

export const incrementCount = (m: Map<string, number>, key: string): void => {
	m.set(key, Num.increment(m.get(key) ?? 0))
}

export const mapToObject = (m: Map<string, number>): Record<string, number> => {
	const obj: Record<string, number> = {}
	for (const [k, v] of m) obj[k] = v
	return obj
}
