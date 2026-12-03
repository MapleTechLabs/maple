/** Collects samples and writes the JSON result and the markdown summary (before, after, delta). */
import type { Side } from "./scenario"
import type { Metrics } from "./measure"

export interface Sample {
	readonly scenario: string
	readonly case: string
	readonly throttle: number
	readonly side: Side
	readonly run: number
	readonly metrics: Metrics
}

export interface Stat {
	readonly n: number
	readonly median: number
	readonly p95: number
	readonly min: number
	readonly max: number
	readonly values: ReadonlyArray<number>
}

export interface Row {
	readonly scenario: string
	readonly case: string
	readonly metric: string
	readonly throttle: number
	readonly before: Stat | undefined
	readonly after: Stat | undefined
	/** (after - before) / before of the medians, in percent. */
	readonly deltaPct: number | undefined
}

const percentile = (sorted: ReadonlyArray<number>, p: number): number => {
	if (sorted.length === 0) return Number.NaN
	// Nearest rank: with few runs p95 is the worst run, which is the honest answer.
	const rank = Math.ceil((p / 100) * sorted.length)
	return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? Number.NaN
}

export const stat = (values: ReadonlyArray<number>): Stat => {
	const sorted = [...values].sort((a, b) => a - b)
	return {
		n: sorted.length,
		median:
			sorted.length % 2 === 1
				? (sorted[(sorted.length - 1) / 2] ?? 0)
				: ((sorted[sorted.length / 2 - 1] ?? 0) + (sorted[sorted.length / 2] ?? 0)) / 2,
		p95: percentile(sorted, 95),
		min: sorted[0] ?? Number.NaN,
		max: sorted[sorted.length - 1] ?? Number.NaN,
		values,
	}
}

export const summarize = (samples: ReadonlyArray<Sample>): ReadonlyArray<Row> => {
	const groups = new Map<
		string,
		{
			scenario: string
			case: string
			metric: string
			throttle: number
			before: Array<number>
			after: Array<number>
		}
	>()
	for (const sample of samples) {
		for (const [metric, value] of Object.entries(sample.metrics)) {
			if (!Number.isFinite(value)) continue
			const key = JSON.stringify([sample.scenario, sample.case, metric, sample.throttle])
			const group = groups.get(key) ?? {
				scenario: sample.scenario,
				case: sample.case,
				metric,
				throttle: sample.throttle,
				before: [],
				after: [],
			}
			group[sample.side].push(value)
			groups.set(key, group)
		}
	}
	return [...groups.values()].map((group) => {
		const before = group.before.length > 0 ? stat(group.before) : undefined
		const after = group.after.length > 0 ? stat(group.after) : undefined
		const deltaPct =
			before !== undefined && after !== undefined && before.median !== 0
				? ((after.median - before.median) / Math.abs(before.median)) * 100
				: undefined
		return {
			scenario: group.scenario,
			case: group.case,
			metric: group.metric,
			throttle: group.throttle,
			before,
			after,
			deltaPct,
		}
	})
}

const format = (value: number | undefined): string => {
	if (value === undefined || Number.isNaN(value)) return "-"
	if (Math.abs(value) >= 100) return value.toFixed(0)
	if (Math.abs(value) >= 10) return value.toFixed(1)
	return value.toFixed(2)
}

const formatDelta = (delta: number | undefined): string =>
	delta === undefined || Number.isNaN(delta) ? "-" : `${delta > 0 ? "+" : ""}${delta.toFixed(1)}%`

/** The metrics shown in the summary per scenario; the JSON keeps all of them. */
const HEADLINE = new Map<string, ReadonlyArray<string>>(
	Object.entries({
		render: [
			"contentMs",
			"settledMs",
			"totalBlockingMs",
			"longTasks",
			"scriptMs",
			"droppedFrames",
			"p95FrameMs",
			"heapMb",
		],
		navigation: ["contentMs", "settledMs", "totalBlockingMs", "scriptMs"],
		dashboards: [
			"firstTileMs",
			"visibleTilesMs",
			"settledMs",
			"allTilesMs",
			"totalBlockingMs",
			"scriptMs",
			"heapMb",
			"droppedFrames",
			"p95FrameMs",
		],
		load: [
			"jsKbGzip",
			"jsKbDecoded",
			"jsRequests",
			"fcpMs",
			"lcpMs",
			"contentMs",
			"ttiMs",
			"totalBlockingMs",
			"entryKbGzip",
			"entryKbRaw",
		],
	}),
)

export interface RunMeta {
	readonly startedAt: string
	readonly finishedAt: string
	readonly runs: number
	readonly throttles: ReadonlyArray<number>
	readonly scenarios: ReadonlyArray<{
		readonly name: string
		readonly description: string
		readonly parity: string
	}>
	readonly builds: Record<Side, { readonly ref: string; readonly sha: string }>
	readonly machine: {
		readonly platform: string
		readonly arch: string
		readonly cpus: string
		readonly cores: number
		readonly memoryGb: number
		readonly loadAvg: ReadonlyArray<number>
	}
	readonly chromium: string
	readonly smoke: boolean
}

export const markdown = (meta: RunMeta, rows: ReadonlyArray<Row>): string => {
	const out: Array<string> = []
	out.push(`# Effect UI migration benchmark${meta.smoke ? " (smoke run: not a measurement)" : ""}`)
	out.push("")
	out.push(
		`- Before: \`${meta.builds.before.ref}\` (${meta.builds.before.sha.slice(0, 10)}); after: \`${meta.builds.after.ref}\` (${meta.builds.after.sha.slice(0, 10)})`,
	)
	out.push(
		`- ${meta.runs} run(s) per case and side, CPU throttle ${meta.throttles.map((t) => `${t}x`).join(", ")}, ${meta.chromium}`,
	)
	out.push(
		`- ${meta.machine.cpus} (${meta.machine.cores} cores, ${meta.machine.memoryGb} GB), load average at start ${meta.machine.loadAvg.map((l) => l.toFixed(2)).join(" ")}`,
	)
	out.push(`- ${meta.startedAt} to ${meta.finishedAt}`)
	out.push("")
	out.push(
		"Median of the runs; p95 is nearest-rank (with few runs, the worst run). Delta is after against before on the median: negative is faster or smaller. Times in ms, sizes in KB or MB.",
	)
	for (const scenario of meta.scenarios) {
		const headline = HEADLINE.get(scenario.name) ?? []
		const scenarioRows = rows.filter(
			(row) => row.scenario === scenario.name && headline.includes(row.metric),
		)
		if (scenarioRows.length === 0) continue
		out.push("")
		out.push(`## ${scenario.name}`)
		out.push("")
		out.push(scenario.description)
		out.push("")
		out.push(`Input parity: ${scenario.parity}`)
		for (const throttle of meta.throttles) {
			const forThrottle = scenarioRows.filter((row) => row.throttle === throttle)
			if (forThrottle.length === 0) continue
			out.push("")
			out.push(`### CPU ${throttle}x`)
			out.push("")
			out.push("| Case | Metric | Before median | After median | Delta | Before p95 | After p95 |")
			out.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |")
			// Cases in the order they ran, each case's metrics in headline order.
			const cases = [...new Set(forThrottle.map((row) => row.case))]
			const ordered = cases.flatMap((name) =>
				headline.flatMap((metric) =>
					forThrottle.filter((row) => row.case === name && row.metric === metric),
				),
			)
			for (const row of ordered)
				out.push(
					`| ${row.case} | ${row.metric} | ${format(row.before?.median)} | ${format(row.after?.median)} | ${formatDelta(row.deltaPct)} | ${format(row.before?.p95)} | ${format(row.after?.p95)} |`,
				)
		}
	}
	const failed = rows.filter((row) => row.metric === "failed")
	if (failed.length > 0) {
		out.push("")
		out.push("## Failed cases")
		out.push("")
		for (const row of failed)
			out.push(
				`- ${row.scenario} / ${row.case} at ${row.throttle}x: before ${row.before?.n ?? 0}, after ${row.after?.n ?? 0} failed run(s)`,
			)
	}
	out.push("")
	return out.join("\n")
}
