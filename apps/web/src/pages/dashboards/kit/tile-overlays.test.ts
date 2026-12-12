import { buildCommitMarkers } from "../../../kit/service-metrics/marker-layout"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { exemplarSoftMax } from "../../metrics/exemplars"
import { deployScopeOf, exemplarQueryOf, exemplarScopeOf, releasePoints } from "./tile-overlays"
import { stretchedAxis } from "./tiles-chart"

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

	it("keeps the environment the queries agree on", () => {
		expect(scopeOf('service.name = "checkout" AND deployment.environment = "production"')).toMatchObject({
			environments: ["production"],
		})
		expect(scopeOf('service.name = "checkout" AND env = "staging"')).toMatchObject({
			environments: ["staging"],
		})
	})

	it("reads a resource-prefixed key as the key it filters", () => {
		expect(
			scopeOf('resource.service.name = "checkout" AND resource.deployment.environment = "staging"'),
		).toEqual({ serviceName: "checkout", environments: ["staging"], ...WINDOW })
		// The staging-only lines never get production's deploys.
		expect(
			scopeOf(
				'service.name = "checkout" AND resource.deployment.environment.name = "staging"',
				'service.name = "checkout"',
			),
		).toBeNull()
	})

	it("marks nothing when an alias sits under resource., which filters some other attribute", () => {
		expect(scopeOf('resource.service = "checkout"')).toBeNull()
		expect(scopeOf('service.name = "checkout" AND resource.service = "cart"')).toBeNull()
		expect(scopeOf('service.name = "checkout" AND resource.env = "staging"')).toBeNull()
		expect(
			scopeOf('service.name = "checkout" AND (resource.environment = "a" OR region = "b")'),
		).toBeNull()
		// Any other resource attribute narrows the lines and leaves the service's markers.
		expect(scopeOf('service.name = "checkout" AND resource.k8s.namespace.name = "shop"')).toMatchObject({
			serviceName: "checkout",
			environments: [],
		})
	})

	it("reads a clause the way its source does", () => {
		const logs = (whereClause: string) =>
			Option.getOrNull(deployScopeOf(request([traces(whereClause, { dataSource: "logs" })])))
		const events = (whereClause: string) =>
			Option.getOrNull(deployScopeOf(request([traces(whereClause, { dataSource: "product_events" })])))
		// Logs ignore a bare environment: the lines cover every environment, so nothing is marked.
		expect(logs('service.name = "checkout" AND env = "production"')).toBeNull()
		expect(
			logs('service.name = "checkout" AND resource.deployment.environment = "production"'),
		).toMatchObject({ environments: ["production"] })
		// Product events filter the bare service, and read a resource. key as a track() prop.
		expect(events('service.name = "checkout"')).toMatchObject({ serviceName: "checkout" })
		expect(events('resource.service.name = "checkout"')).toBeNull()
		expect(events('service.name = "checkout" AND env = "production"')).toBeNull()
	})

	it("holds for metrics and logs queries as for traces", () => {
		const scoped = { whereClause: 'service.name = "checkout"' }
		expect(
			Option.getOrNull(
				deployScopeOf(request([metric(scoped), traces(scoped.whereClause, { dataSource: "logs" })])),
			),
		).toMatchObject({ serviceName: "checkout" })
		expect(Option.isNone(deployScopeOf(request([metric(scoped), metric()])))).toBe(true)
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
		// The engine lowers OR groups for some keys only: the lines may not be narrowed as the group reads.
		expect(scopeOf('service.name = "checkout" AND (env = "production" OR env = "staging")')).toBeNull()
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
		// Only an area stacks: a line with a leftover flag still draws one line per series.
		expect(Option.isSome(exemplarQueryOf([metric()], { ...LINE, stacked: true }))).toBe(true)
		expect(Option.isSome(exemplarQueryOf([metric()], { ...LINE, category: "area" }))).toBe(true)
	})

	it("is none for a count, a sum, a second query, a formula, bars, a stacked area or a log axis", () => {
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
		expect(none([metric()], { ...LINE, category: "area", stacked: true })).toBe(true)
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

describe("the y axis under exemplars", () => {
	const dot = (value: number) => ({
		bucket: "2026-09-30T12:30:00.000Z",
		timestamp: "2026-09-30T12:37:00.000Z",
		value,
		traceId: "t",
		spanId: "s",
		serviceName: "checkout",
	})
	const AXIS = { thresholds: [], logScale: false, softMin: null, softMax: null, fitYAxisToData: false }

	it("reaches the highest exemplar, but at most four times the line's own top", () => {
		expect(exemplarSoftMax([dot(0.8), dot(0.5)], 0.3)).toBe(0.8)
		expect(exemplarSoftMax([dot(9)], 0.3)).toBeCloseTo(1.2)
		// A flat zero line has no top to measure against.
		expect(exemplarSoftMax([dot(9)], 0)).toBe(9)
	})

	it("never lowers a soft top the widget set, and leaves the axis alone with no dots", () => {
		expect(stretchedAxis(AXIS, undefined)).toBe(AXIS)
		expect(stretchedAxis(AXIS, 0.8).softMax).toBe(0.8)
		expect(stretchedAxis({ ...AXIS, softMax: 2 }, 0.8).softMax).toBe(2)
		expect(stretchedAxis({ ...AXIS, softMax: 0.5 }, 0.8).softMax).toBe(0.8)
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

	it("reads the interval off the closest buckets when the chart opens on a gap", () => {
		const gapped = ["2026-09-30T12:00:00.000Z", "2026-09-30T13:00:00.000Z", "2026-09-30T13:30:00.000Z"]
		expect(
			Arr.map(
				releasePoints(
					[deploy("a", "2026-09-30T12:40:00.000Z"), deploy("b", "2026-09-30T13:40:00.000Z")],
					gapped,
				),
				(point) => point.bucket,
			),
		).toEqual(["2026-09-30T12:30:00.000Z", "2026-09-30T13:30:00.000Z"])
	})

	it("is empty with no chart buckets", () => {
		expect(releasePoints([deploy("a", "2026-09-30T12:04:10.000Z")], [])).toEqual([])
	})
})
