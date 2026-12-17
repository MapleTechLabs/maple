import type { LabelMatcher, PushdownRequest, SelectorRequest } from "@maple/promql"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { OrgId } from "@maple/primitives"
import type { CatalogMetric } from "./names"
import {
	buildExemplarQueries,
	buildPushdownQuery,
	buildSelectorQueries,
	mergeExemplarSeries,
	type PromqlExemplar,
	selectsTargetInfo,
} from "./source"

const name = (op: LabelMatcher["op"], value: string): LabelMatcher => ({ name: "__name__", op, value })

const options = { orgId: OrgId.make("org_source"), maxSeries: 100 }

const selector = (matchers: ReadonlyArray<LabelMatcher>): SelectorRequest => ({
	metricName: undefined,
	matchers,
	startMs: 0,
	endMs: 300_000,
	originMs: 0,
	widthMs: 60_000,
	needsValues: false,
})

const tables = (matchers: ReadonlyArray<LabelMatcher>, catalog: ReadonlyArray<CatalogMetric>) =>
	Arr.map(buildSelectorQueries(selector(matchers), catalog, options), (plan) => plan.table)

/** A target that exposes its own `target_info`, stored like any gauge. */
const stored: CatalogMetric = { metricName: "target_info", metricType: "gauge", isMonotonic: false, unit: "" }

describe("target_info", () => {
	it("is read only when a selector names it exactly", () => {
		expect(selectsTargetInfo([name("=", "target_info")])).toBe(true)
		expect(selectsTargetInfo([name("=", "target_info"), name("!=", "up")])).toBe(true)
		expect(selectsTargetInfo([name("=", "target_info"), name("!~", "target_.*")])).toBe(false)
		// A regex or no name selects the metrics it selected before the series existed.
		expect(selectsTargetInfo([name("=~", "target_info")])).toBe(false)
		expect(selectsTargetInfo([name("=~", ".+")])).toBe(false)
		expect(selectsTargetInfo([{ name: "job", op: "=", value: "api" }])).toBe(false)
		expect(selectsTargetInfo([name("=", "up")])).toBe(false)
	})

	it("needs no catalog entry, and is read beside a stored metric of that name", () => {
		expect(tables([name("=", "target_info")], [])).toEqual(["target_info"])
		expect(tables([name("=", "target_info")], [stored])).toEqual(["metrics_gauge", "target_info"])
		expect(tables([name("=~", "target_.+")], [stored])).toEqual(["metrics_gauge"])
		expect(tables([name("=", "up")], [stored])).toEqual([])
	})

	it("carries a twin that reads no rollup, for a warehouse without metric_resources", () => {
		const plans = buildSelectorQueries(selector([name("=", "target_info")]), [stored], options)
		const sqlOf = (compiled: (typeof plans)[number]["compiled"]) => Effect.runSync(compiled).sql
		const [gauge, synthesized] = plans
		// The stored metric is read from its table alone, so it needs no twin.
		expect(gauge?.withoutRollup).toBeUndefined()
		expect(sqlOf(gauge!.compiled)).not.toContain("metric_resources")
		expect(sqlOf(synthesized!.compiled)).toContain("FROM metric_resources")
		expect(sqlOf(synthesized!.compiled)).toContain("metric_resources.OrgId = 'org_source'")
		const twin = sqlOf(synthesized!.withoutRollup!)
		expect(twin).not.toContain("metric_resources")
		// Both read every metric table: the rollup only takes over where its coverage starts.
		for (const read of [sqlOf(synthesized!.compiled), twin]) {
			for (const table of [
				"metrics_sum",
				"metrics_gauge",
				"metrics_histogram",
				"metrics_exponential_histogram",
			]) {
				expect(read).toContain(`FROM ${table}\n`)
			}
		}
	})

	it("is never pushed down, which would read the stored metric alone", () => {
		const request: PushdownRequest = {
			metricName: "target_info",
			matchers: [name("=", "target_info")],
			offsetMs: 0,
			func: "last",
			rangeMs: 300_000,
			startMs: 0,
			stepMs: 60_000,
			steps: 5,
			widthMs: 60_000,
			aggregation: { op: "count", by: ["job"] },
		}
		expect(buildPushdownQuery(request, [stored], options)).toBeUndefined()
		const other = { ...request, metricName: "up", matchers: [name("=", "up")] }
		expect(buildPushdownQuery(other, [{ ...stored, metricName: "up" }], options)).toBeDefined()
	})
})

describe("an le matcher", () => {
	const le: LabelMatcher = { name: "le", op: "=", value: "keep" }
	const gauge: CatalogMetric = {
		metricName: "tank.level",
		metricType: "gauge",
		isMonotonic: false,
		unit: "",
	}
	const histogram: CatalogMetric = {
		metricName: "rpc.duration",
		metricType: "histogram",
		isMonotonic: false,
		unit: "s",
	}
	/** The attribute read a pushed-down `le` matcher compiles to. */
	const ATTRIBUTE_LE = /\['le'\]\)+ = 'keep'/

	const selectorSql = (metric: string, catalog: ReadonlyArray<CatalogMetric>) =>
		Arr.map(
			buildSelectorQueries(selector([name("=", metric), le]), catalog, options),
			(plan) => Effect.runSync(plan.compiled).sql,
		)

	const exemplarSql = (metric: string, catalog: ReadonlyArray<CatalogMetric>) =>
		Arr.map(
			buildExemplarQueries([name("=", metric), le], { startMs: 0, endMs: 300_000 }, catalog, {
				orgId: options.orgId,
				perSeries: 100,
				limit: 201,
			}),
			(plan) => Effect.runSync(plan.compiled).sql,
		)

	it("runs in SQL, before the series cap, where le is an attribute", () => {
		for (const sql of [
			...selectorSql("tank_level", [gauge]),
			...selectorSql("target_info", []),
			...selectorSql("rpc_duration_seconds_count", [histogram]),
		]) {
			expect(sql).toMatch(ATTRIBUTE_LE)
		}
		expect(selectorSql("target_info", [])).toHaveLength(1)
	})

	it("stays the bound of a bucket, never an attribute read", () => {
		const [sql = ""] = selectorSql("rpc_duration_seconds_bucket", [histogram])
		expect(sql).not.toMatch(ATTRIBUTE_LE)
		// `keep` names no bound, so no bucket can match.
		expect(sql).toContain("WHERE (0)")
	})

	it("narrows a gauge's exemplars in SQL and never a histogram's", () => {
		expect(exemplarSql("tank_level", [gauge])).toEqual([expect.stringMatching(ATTRIBUTE_LE)])
		const [bounded = ""] = exemplarSql("rpc_duration_seconds_bucket", [histogram])
		expect(bounded).toContain("FROM metrics_histogram")
		expect(bounded).not.toMatch(ATTRIBUTE_LE)
	})
})

describe("mergeExemplarSeries", () => {
	const exemplar = (timestampMs: number, value: number, traceId: string): PromqlExemplar => ({
		timestampMs,
		value,
		traceId,
		spanId: "",
	})
	const series = (source: string, route: string, exemplars: ReadonlyArray<PromqlExemplar>) => ({
		source,
		labels: { __name__: "calls_total", job: "api", route },
		exemplars,
	})
	// Ten slots of 100 ms over the window.
	const window = { startMs: 1_000, endMs: 1_999 }

	it("joins series of one label set, one exemplar per slot, and leaves the others alone", () => {
		const a = series("dotted", "/a", [exemplar(1_010, 5, "a1"), exemplar(1_950, 1, "a2")])
		const b = series("other", "/b", [exemplar(1_020, 9, "b1"), exemplar(1_030, 9, "b2")])
		const c = series("underscored", "/a", [exemplar(1_090, 5, "c1"), exemplar(1_500, 2, "c2")])
		expect(mergeExemplarSeries([a, b, c], window, 10)).toEqual([
			// The first slot holds two of equal value: the later one, as the read's own pick.
			series("dotted", "/a", [
				exemplar(1_090, 5, "c1"),
				exemplar(1_500, 2, "c2"),
				exemplar(1_950, 1, "a2"),
			]),
			b,
		])
	})

	it("keeps label sets apart when a value holds what could pass for another label", () => {
		const one = { source: "one", labels: { a: "x\u0000b\u0000y" }, exemplars: [exemplar(1_010, 5, "t1")] }
		const two = { source: "two", labels: { a: "x", b: "y" }, exemplars: [exemplar(1_020, 9, "t2")] }
		expect(mergeExemplarSeries([one, two], window, 10)).toEqual([one, two])
	})
})
