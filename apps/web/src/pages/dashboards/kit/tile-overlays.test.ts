import { buildCommitMarkers } from "../../../kit/service-metrics/marker-layout"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { deployScopeOf, exemplarQueryOf, exemplarScopeOf, releasePoints } from "./tile-overlays"

const WINDOW = { startTime: "2026-09-30 12:00:00", endTime: "2026-10-01 12:00:00" }

const traces = (whereClause: string, fields: Readonly<Record<string, unknown>> = {}) => ({
	id: "a",
	name: "A",
	enabled: true,
	whereClause,
	aggregation: "count",
	dataSource: "traces",
	...fields,
})

const metric = (fields: Readonly<Record<string, unknown>> = {}) => ({
	id: "a",
	name: "A",
	enabled: true,
	whereClause: "",
	aggregation: "p95",
	dataSource: "metrics",
	metricName: "http.server.request.duration",
	metricType: "histogram",
	...fields,
})

const request = (queries: ReadonlyArray<unknown>, params: Readonly<Record<string, unknown>> = {}) => ({
	endpoint: "custom_query_builder_timeseries",
	params: { ...WINDOW, queries, ...params },
})

const scopeOf = (...clauses: ReadonlyArray<string>) =>
	Option.getOrNull(deployScopeOf(request(Arr.map(clauses, (clause) => traces(clause)))))

describe("a tile's deploy scope", () => {
	it("is the one service every query pins, over the tile's window", () => {
		expect(scopeOf('service.name = "checkout"', 'service = "checkout" AND has_error = true')).toEqual({
			serviceName: "checkout",
			environments: [],
			...WINDOW,
		})
	})

	it("keeps the environments the queries agree on", () => {
		expect(scopeOf('service.name = "checkout" AND deployment.environment = "production"')).toMatchObject({
			environments: ["production"],
		})
		expect(
			scopeOf('service.name = "checkout" AND (env = "production" OR env = "staging")'),
		).toMatchObject({ environments: ["production", "staging"] })
	})

	it("is nothing unless one service is pinned by every query that runs", () => {
		expect(scopeOf("")).toBeNull()
		expect(scopeOf('service.name != "checkout"')).toBeNull()
		expect(scopeOf('service.name = "checkout"', 'service.name = "cart"')).toBeNull()
		expect(scopeOf('service.name = "checkout"', "has_error = true")).toBeNull()
		expect(scopeOf('(service.name = "checkout" OR service.name = "cart")')).toBeNull()
		// Lines of two environments under markers of one would mislead.
		expect(
			scopeOf('service.name = "checkout" AND env = "production"', 'service.name = "checkout"'),
		).toBeNull()
		expect(scopeOf('service.name = "checkout" AND env != "staging"')).toBeNull()
	})

	it("ignores a disabled query and reads no other endpoint", () => {
		const disabled = traces('service.name = "cart"', { enabled: false })
		expect(Option.isSome(deployScopeOf(request([traces('service.name = "checkout"'), disabled])))).toBe(
			true,
		)
		expect(
			Option.isNone(
				deployScopeOf({ endpoint: "errors_by_type", params: { ...WINDOW, service: "checkout" } }),
			),
		).toBe(true)
	})
})

const LINE = { category: "line", stacked: false, logScale: false, formulaCount: 0 }

describe("the query whose exemplars fit a chart", () => {
	it("is the one drawn metric query whose line reads as an observation does", () => {
		expect(Option.isSome(exemplarQueryOf([metric()], LINE))).toBe(true)
		expect(
			Option.isSome(exemplarQueryOf([metric({ metricType: "gauge", aggregation: "avg" })], LINE)),
		).toBe(true)
		expect(Option.isSome(exemplarQueryOf([metric(), metric({ hidden: true })], LINE))).toBe(true)
	})

	it("is none for a count, a sum, a second line, a formula, bars, a stack or a log axis", () => {
		const none = (
			queries: ReadonlyArray<ReturnType<typeof metric> | ReturnType<typeof traces>>,
			chart = LINE,
		) => Option.isNone(exemplarQueryOf(queries, chart))
		expect(none([metric({ aggregation: "count" })])).toBe(true)
		expect(none([metric({ metricType: "sum", aggregation: "rate" })])).toBe(true)
		expect(none([metric(), metric()])).toBe(true)
		expect(none([metric({ metricName: "" })])).toBe(true)
		expect(none([traces("")])).toBe(true)
		expect(none([metric()], { ...LINE, formulaCount: 1 })).toBe(true)
		expect(none([metric()], { ...LINE, category: "bar" })).toBe(true)
		expect(none([metric()], { ...LINE, stacked: true })).toBe(true)
		expect(none([metric()], { ...LINE, logScale: true })).toBe(true)
	})
})

describe("a tile's exemplar scope", () => {
	const asked = { display: { chartPresentation: { exemplars: true } } }

	it("is read only by a tile that asked, with the tile's own bucket width", () => {
		const planned = request([metric()], { maxDataPoints: 600 })
		expect(Option.getOrNull(exemplarScopeOf(asked, "line", planned))).toMatchObject({
			...WINDOW,
			maxDataPoints: 600,
			query: { metricName: "http.server.request.duration", aggregation: "p95" },
		})
		expect(Option.isNone(exemplarScopeOf({ display: {} }, "line", planned))).toBe(true)
		expect(Option.isNone(exemplarScopeOf(asked, "bar", planned))).toBe(true)
		expect(
			Option.isNone(
				exemplarScopeOf(
					{ display: { ...asked.display, yAxis: { logScale: true } } },
					"line",
					planned,
				),
			),
		).toBe(true)
	})
})

describe("a tile's release timeline", () => {
	const buckets = ["2026-09-30T12:00:00.000Z", "2026-09-30T12:30:00.000Z", "2026-09-30T13:00:00.000Z"]
	const deploy = (commitSha: string, firstSeen: string) => ({
		commitSha,
		firstSeen,
		spanCount: 10,
		errorCount: 1,
	})

	it("floors each commit to the chart bucket that first saw it", () => {
		expect(
			releasePoints(
				[deploy("a", "2026-09-30T12:04:10.000Z"), deploy("b", "2026-09-30T12:59:59.000Z")],
				buckets,
			),
		).toEqual([
			{ bucket: buckets[0], commitSha: "a", count: 10, errorCount: 1 },
			{ bucket: buckets[1], commitSha: "b", count: 10, errorCount: 1 },
		])
	})

	it("reads the versions already serving in the first bucket as the baseline, not as deploys", () => {
		const points = releasePoints(
			[
				deploy("old", "2026-09-30T12:00:02.000Z"),
				deploy("canary", "2026-09-30T12:11:00.000Z"),
				deploy("new", "2026-09-30T13:05:00.000Z"),
			],
			buckets,
		)
		expect(buildCommitMarkers([...points], buckets)).toEqual([
			{ bucket: buckets[2], label: "new", commits: [{ sha: "new", count: 10 }] },
		])
	})

	it("is empty with no chart buckets", () => {
		expect(releasePoints([deploy("a", "2026-09-30T12:04:10.000Z")], [])).toEqual([])
	})
})
