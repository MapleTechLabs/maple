// The tool analytics fixture, overview half (`buildToolCells`, `buildToolAnalyticsFixture`,
// `toolFixtureFacets`), with its view types restated here.

import type { AiToolsSeriesKind } from "@maple/domain/http"
import {
	EMPTY_MEASURES,
	type ToolBreakdownRow,
	type ToolMeasures,
	type ToolSeriesPoint,
	type ToolTotals,
} from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Array as Arr, String as Str } from "effect"

/** The lab's stand-in for the URL: the toolbar's filters and the scope chips; a URL key may be undefined. */
export type ToolAnalyticsSearch = Readonly<{
	q?: string | undefined
	service?: string | undefined
	env?: string | undefined
	failing?: boolean | undefined
	tool?: string | undefined
	model?: string | undefined
}>

/** `AgentToolsViewData`: what the page's reads return, derived from the cells. */
export type AgentToolsViewData = Readonly<{
	series: ReadonlyArray<ToolSeriesPoint>
	scopeSeries: ReadonlyArray<ToolSeriesPoint>
	seriesKind: AiToolsSeriesKind
	totals: ToolTotals
	previousTotals: ToolTotals | undefined
	allSessions: number
	scopeCalls: number
	tools: ReadonlyArray<ToolBreakdownRow>
}>

export const HOUR = 3_600_000
export const BUCKET_MS = Num.multiply(3, HOUR)
export const BUCKETS = 56
/** Nanoseconds per millisecond — the fixture is written in ms, the view model is ns. */
export const MS = 1_000_000

interface ToolProfile {
	readonly name: string
	readonly service: string
	readonly env: string
	/** Calls per bucket at the profile's baseline. */
	readonly rate: number
	readonly errorRate: number
	readonly p50Ms: number
	/** Tail multiplier on p50 — 30 is the "usually instant, sometimes hangs" shape. */
	readonly tail: number
	readonly models: ReadonlyArray<string>
}

const PROFILES: ReadonlyArray<ToolProfile> = [
	{
		name: "read_file",
		service: "maple-slack-agent",
		env: "production",
		rate: 42,
		errorRate: 0.002,
		p50Ms: 8,
		tail: 4,
		models: ["claude-sonnet-5", "claude-opus-5"],
	},
	{
		name: "bash",
		service: "maple-slack-agent",
		env: "production",
		rate: 26,
		errorRate: 0.06,
		p50Ms: 220,
		tail: 30,
		models: ["claude-sonnet-5", "claude-opus-5", "openai/gpt-5.6"],
	},
	{
		name: "run_tests",
		service: "ci-runner",
		env: "production",
		rate: 9,
		errorRate: 0.21,
		p50Ms: 41_000,
		tail: 6,
		models: ["claude-opus-5", "openai/gpt-5.6"],
	},
	{
		name: "search_source_code",
		service: "research-worker",
		env: "staging",
		rate: 14,
		errorRate: 0.01,
		p50Ms: 380,
		tail: 9,
		models: ["claude-sonnet-5", "gemini-3-pro"],
	},
	{
		name: "deploy_preview_environment_and_wait",
		service: "ci-runner",
		env: "staging",
		rate: 3,
		errorRate: 0.44,
		p50Ms: 96_000,
		tail: 3,
		models: ["claude-opus-5"],
	},
	{
		name: "web_fetch",
		service: "research-worker",
		env: "production",
		rate: 6,
		errorRate: 0.11,
		p50Ms: 1_400,
		tail: 12,
		models: ["gemini-3-pro", "openai/gpt-5.6"],
	},
	{
		name: "grep",
		service: "maple-slack-agent",
		env: "production",
		rate: 4,
		errorRate: 0,
		p50Ms: 30,
		tail: 3,
		models: ["claude-sonnet-5"],
	},
	{
		name: "list_dashboards",
		service: "api",
		env: "production",
		rate: 2,
		errorRate: 0,
		p50Ms: 120,
		tail: 2,
		models: ["claude-sonnet-5"],
	},
	// The three tools the detail view opens on, at the volumes their failures
	// were recorded against — see the error groups further down.
	{
		name: "submit_candidate",
		service: "maple-investigations",
		env: "production",
		rate: 18,
		errorRate: 0.55,
		p50Ms: 1,
		tail: 3,
		models: ["z-ai/glm-5.3-flash:nitro"],
	},
	{
		name: "query_data",
		service: "maple-investigations",
		env: "production",
		rate: 32,
		errorRate: 0.03,
		p50Ms: 640,
		tail: 8,
		models: ["z-ai/glm-5.3-flash:nitro"],
	},
	{
		name: "sandbox_exec",
		service: "maple-chat",
		env: "production",
		rate: 2,
		errorRate: 0.1,
		p50Ms: 8_400,
		tail: 4,
		models: ["claude-sonnet-5"],
	},
]

/** Deterministic pseudo-noise: a fixture that changed on reload is useless for review. */
function wobble(seed: number): number {
	const x = Num.multiply(Math.sin(Num.multiply(seed, 12.9898)), 43758.5453)
	return Num.subtract(x, Math.floor(x))
}

export interface ToolFixtureCell extends ToolMeasures {
	readonly bucket: number
	readonly tool: string
	readonly model: string
	readonly service: string
	readonly env: string
}

/** The week, as flat cells. One pass, so the whole lab shares one dataset. */
export function buildToolCells(nowMs: number): ReadonlyArray<ToolFixtureCell> {
	const cells: ToolFixtureCell[] = []
	const start = Num.subtract(nowMs, Num.multiply(BUCKETS, BUCKET_MS))

	Arr.forEach(PROFILES, (profile, profileIndex) => {
		for (let index = 0; index < BUCKETS; index = Num.increment(index)) {
			const bucket = Num.sum(start, Num.multiply(index, BUCKET_MS))
			// A diurnal swing plus per-bucket noise, so the lines have shape.
			const hourOfDay = Num.divideUnsafe(Num.remainder(Num.divideUnsafe(bucket, HOUR), 24), 24)
			const diurnal = Num.sum(
				0.55,
				Num.multiply(
					0.45,
					Math.sin(Num.subtract(Num.multiply(Num.multiply(hourOfDay, Math.PI), 2), 1.2)),
				),
			)
			const noise = Num.sum(
				0.7,
				Num.multiply(wobble(Num.sum(Num.multiply(profileIndex, 97), index)), 0.6),
			)
			// `run_tests` regresses through the back half of the window. It is the
			// one thing this page exists to make visible, so the fixture has one.
			const regression =
				profile.name === "run_tests" && index > Num.multiply(BUCKETS, 0.6)
					? Num.sum(1, Num.divideUnsafe(Num.subtract(index, Num.multiply(BUCKETS, 0.6)), 14))
					: 1

			Arr.forEach(profile.models, (model, modelIndex) => {
				const share = Num.divideUnsafe(1, profile.models.length)
				const calls = Num.ReducerMax.combine(
					0,
					Num.round(
						Num.multiply(Num.multiply(Num.multiply(profile.rate, diurnal), noise), share),
						0,
					),
				)
				if (calls === 0) return
				// One model is consistently the worse one — the comparison the Models
				// panel exists for.
				const modelPenalty = modelIndex === 0 ? 1 : 1.6
				const errors = Num.round(
					Num.multiply(
						Num.multiply(Num.multiply(calls, profile.errorRate), modelPenalty),
						regression,
					),
					0,
				)
				const p50 = Num.multiply(
					Num.multiply(Num.multiply(Num.multiply(profile.p50Ms, MS), modelPenalty), regression),
					Num.sum(0.85, Num.multiply(wobble(Num.sum(index, modelIndex)), 0.3)),
				)
				cells.push({
					bucket,
					tool: profile.name,
					model,
					service: profile.service,
					env: profile.env,
					calls,
					// Roughly a session per handful of calls, floored at one.
					sessions: Num.ReducerMax.combine(1, Num.round(Num.divideUnsafe(calls, 6), 0)),
					errors: Num.ReducerMin.combine(calls, errors),
					p50,
					p90: Num.multiply(p50, Num.sum(1, Num.multiply(Num.decrement(profile.tail), 0.35))),
					p95: Num.multiply(p50, profile.tail),
				})
			})
		}
	})

	return cells
}
/**
 * Roll cells up by a key, adding the counts and call-weighting the percentiles.
 * A fixture's shortcut only: two p90s do not combine into the p90 of their
 * union, which is why the real reads merge inside the query.
 */
export function rollup(
	cells: ReadonlyArray<ToolFixtureCell>,
	keyOf: (cell: ToolFixtureCell) => string,
): Map<string, ToolMeasures> {
	const sums = new Map<string, ToolMeasures>()
	const weights = new Map<string, { p50: number; p90: number; p95: number }>()

	for (const cell of cells) {
		const key = keyOf(cell)
		const previous = sums.get(key) ?? EMPTY_MEASURES
		const weight = weights.get(key) ?? { p50: 0, p90: 0, p95: 0 }
		weights.set(key, {
			p50: Num.sum(weight.p50, Num.multiply(cell.p50, cell.calls)),
			p90: Num.sum(weight.p90, Num.multiply(cell.p90, cell.calls)),
			p95: Num.sum(weight.p95, Num.multiply(cell.p95, cell.calls)),
		})
		sums.set(key, {
			calls: Num.sum(previous.calls, cell.calls),
			sessions: Num.sum(previous.sessions, cell.sessions),
			errors: Num.sum(previous.errors, cell.errors),
			p50: 0,
			p90: 0,
			p95: 0,
		})
	}

	const out = new Map<string, ToolMeasures>()
	for (const [key, value] of sums) {
		const weight = weights.get(key) ?? { p50: 0, p90: 0, p95: 0 }
		out.set(key, {
			...value,
			p50: value.calls > 0 ? Num.divideUnsafe(weight.p50, value.calls) : 0,
			p90: value.calls > 0 ? Num.divideUnsafe(weight.p90, value.calls) : 0,
			p95: value.calls > 0 ? Num.divideUnsafe(weight.p95, value.calls) : 0,
		})
	}
	return out
}

/**
 * The page's data under a scope, derived the way the four endpoints would derive
 * it — including the asymmetry that matters: the Tools table ignores the tool
 * selection and the Models panel ignores the model selection, so neither can
 * strand the reader on a table holding only the row they already picked.
 */
export function buildToolAnalyticsFixture(
	search: ToolAnalyticsSearch,
	nowMs: number,
	cells: ReadonlyArray<ToolFixtureCell>,
): AgentToolsViewData {
	const needle = Str.toLowerCase(Str.trim(search.q ?? ""))
	const filtered = Arr.filter(cells, (cell) => {
		if (needle !== "" && !Str.includes(needle)(Str.toLowerCase(cell.tool))) return false
		if (search.service !== undefined && cell.service !== search.service) return false
		if (search.env !== undefined && cell.env !== search.env) return false
		if (search.failing === true && cell.errors === 0) return false
		return true
	})

	const scoped = Arr.filter(
		filtered,
		(cell) =>
			(search.tool === undefined || cell.tool === search.tool) &&
			(search.model === undefined || cell.model === search.model),
	)

	// The chart's split follows the selection, exactly as `aiToolsSeriesKind`
	// derives it server-side: by tool until a tool is picked, by the models that
	// tool ran under until a model is, then a single series still named by the
	// tool.
	const seriesKind: AiToolsSeriesKind =
		search.tool !== undefined && search.model === undefined ? "model" : "tool"
	const seriesKeyOf = (cell: ToolFixtureCell) => (seriesKind === "model" ? cell.model : cell.tool)

	// `\u0000` separates the rollup key's two halves: it is the one character a
	// tool or model name cannot contain.
	const series: ToolSeriesPoint[] = Arr.map(
		[...rollup(scoped, (cell) => `${cell.bucket}\u0000${seriesKeyOf(cell)}`).entries()],
		([key, value]) => {
			const [bucket, seriesKey] = Str.split("\u0000")(key)
			return { bucket: Number(bucket), seriesKey: seriesKey ?? "", ...value }
		},
	)

	// The chart's read: the same scope, one series (`split: "none"`).
	const scopeSeries: ToolSeriesPoint[] = Arr.map(
		[...rollup(scoped, (cell) => `${cell.bucket}`).entries()],
		([bucket, value]) => ({ bucket: Number(bucket), seriesKey: "", ...value }),
	)

	const totals: ToolTotals = rollup(scoped, () => "all").get("all") ?? EMPTY_MEASURES

	// The comparison window. The fixture holds no earlier data, so it is modelled
	// as "busier and slower than last week, but failing less" — enough to put
	// every delta arrow and both colours on screen at once.
	const previousTotals: ToolTotals = {
		calls: Num.round(Num.multiply(totals.calls, 0.88), 0),
		sessions: Num.round(Num.multiply(totals.sessions, 0.93), 0),
		errors: Num.round(Num.multiply(totals.errors, 1.15), 0),
		p50: Num.multiply(totals.p50, 0.96),
		p90: Num.multiply(totals.p90, 0.74),
		p95: Num.multiply(totals.p95, 0.7),
	}

	const lastSeenBy = (keyOf: (cell: ToolFixtureCell) => string, pick: (a: number, b: number) => number) => {
		const out = new Map<string, number>()
		for (const cell of filtered) {
			const key = keyOf(cell)
			const seen = out.get(key)
			out.set(key, seen === undefined ? cell.bucket : pick(seen, cell.bucket))
		}
		return out
	}

	const breakdown = (
		rows: ReadonlyArray<ToolFixtureCell>,
		keyOf: (cell: ToolFixtureCell) => string,
	): ReadonlyArray<ToolBreakdownRow> => {
		const lastSeen = lastSeenBy(keyOf, Num.ReducerMax.combine)
		const firstSeen = lastSeenBy(keyOf, Num.ReducerMin.combine)
		return Arr.map([...rollup(rows, keyOf).entries()], ([key, value]) => ({
			key,
			...value,
			lastSeen: lastSeen.get(key) ?? nowMs,
			firstSeen: firstSeen.get(key) ?? nowMs,
		})).sort((a, b) => Num.subtract(b.calls, a.calls))
	}

	const tools = breakdown(
		Arr.filter(filtered, (cell) => search.model === undefined || cell.model === search.model),
		(cell) => cell.tool,
	)

	return {
		series,
		seriesKind,
		scopeSeries,
		totals,
		previousTotals,
		// The denominator, derived as the route derives it: the model-scoped Tools
		// breakdown, before the tool chip.
		scopeCalls: Arr.reduce(tools, 0, (sum, row) => Num.sum(sum, row.calls)),
		tools,
		// The window's whole session population — the real one counts every agent
		// session, including the ones that called no tool at all, so the fixture's
		// is deliberately larger than any tool total.
		allSessions: Num.round(
			Num.multiply(
				Arr.reduce(cells, 0, (sum, cell) => Num.sum(sum, cell.sessions)),
				1.4,
			),
			0,
		),
	}
}

/** The service / model / env options the toolbar's selects offer, counted like
 *  the real facets. */
export function toolFixtureFacets(cells: ReadonlyArray<ToolFixtureCell>) {
	const count = (keyOf: (cell: ToolFixtureCell) => string) => {
		const out = new Map<string, number>()
		for (const cell of cells) {
			const key = keyOf(cell)
			out.set(key, Num.sum(out.get(key) ?? 0, cell.sessions))
		}
		return Arr.map([...out.entries()], ([name, value]) => ({ name, count: value })).sort((a, b) =>
			Num.subtract(b.count, a.count),
		)
	}
	return {
		services: count((cell) => cell.service),
		models: count((cell) => cell.model),
		environments: count((cell) => cell.env),
	}
}
