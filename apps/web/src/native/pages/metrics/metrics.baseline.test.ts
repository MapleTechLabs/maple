// Baselines: the Foldkit metrics pages' HTML per state, written while they still render.
import { OrgId } from "@maple/domain"
import type { MetricDistributionRow, MetricExemplarRow } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Record as Rec, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import type * as SavedViews from "../../../page/kit/saved-views"
import { savedView, viewsDriver } from "../../../page/kit/saved-views/test-views"
import { Message as BrowseMessage } from "../../../page/metrics/browse/message"
import type { Model as BrowseModel } from "../../../page/metrics/browse/model"
import { init as browseInit, update as browseUpdate } from "../../../page/metrics/browse/update"
import { view as browseView } from "../../../page/metrics/browse/view"
import * as AddToDashboard from "../../../page/metrics/detail/add-to-dashboard"
import { Message as DetailMessage } from "../../../page/metrics/detail/message"
import type { Model as DetailModel } from "../../../page/metrics/detail/model"
import {
	init as detailInit,
	update as detailUpdate,
	type Search as DetailSearch,
} from "../../../page/metrics/detail/update"
import { view as detailView } from "../../../page/metrics/detail/view"
import type { MetricRow } from "../../../page/metrics/shared"
import type { MetricsSearch } from "../../../route/search"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const CONTEXT: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const WINDOW = { startTime: "2026-09-30 12:00:00", endTime: "2026-10-01 12:00:00" }
const NOW = Date.UTC(2026, 9, 1, 12)
const FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

const row = (metricName: string, metricType: string, overrides: Partial<MetricRow> = {}): MetricRow => ({
	metricName,
	metricType,
	serviceName: "checkout-api",
	metricDescription: "",
	metricUnit: "",
	dataPointCount: 1200,
	firstSeen: "2026-09-30 12:05:00",
	lastSeen: "2026-10-01 11:58:00",
	isMonotonic: false,
	...overrides,
})

const CATALOG: ReadonlyArray<MetricRow> = [
	row("http.server.request.duration", "histogram", {
		metricUnit: "s",
		metricDescription: "Duration of HTTP server requests.",
	}),
	row("http.server.request.duration", "histogram", { serviceName: "payment-svc", metricUnit: "s" }),
	row("process.cpu.time", "sum", { metricUnit: "s", isMonotonic: true }),
	row("process.memory.usage", "gauge", { metricUnit: "By", serviceName: "" }),
	row("queue.depth", "gauge"),
	row("rpc.latency", "exponential_histogram", { metricUnit: "ms" }),
]

// Browse

const MANY: ReadonlyArray<MetricRow> = Arr.map(Arr.range(1, 30), (index) =>
	row(`app.metric.${Str.padStart(2, "0")(String(index))}`, index % 2 === 0 ? "sum" : "gauge"),
)

type BrowseSearch = typeof MetricsSearch.Type
const browseStep = (model: BrowseModel, message: BrowseMessage) => browseUpdate(model, message, CONTEXT).model

const browseHtml = (model: BrowseModel) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view: browseView,
			viewInputs: { context: CONTEXT },
			toParentMessage: (m) => m,
		}),
	)

const browseWindowed = (search: BrowseSearch = {}): BrowseModel =>
	browseStep(
		browseInit({ search }, CONTEXT).model,
		BrowseMessage.CompletedResolveWindow({ window: WINDOW, nowMs: NOW, mode: "Load" }),
	)

const presence = (status: "present" | "absent") =>
	BrowseMessage.CompletedLoadSignalPresence({
		result: Result.succeed({
			metrics:
				status === "absent" ? { status, lastSeenMs: null } : { status, lastSeenMs: NOW - 60_000 },
		}),
	})

const SUMMARY = [
	{ metricType: "histogram", metricCount: 1, dataPointCount: 2400 },
	{ metricType: "sum", metricCount: 1, dataPointCount: 1200 },
	{ metricType: "gauge", metricCount: 2, dataPointCount: 2400 },
]

const sparkPoints = (base: number) =>
	Arr.map(Arr.range(0, 5), (index) => ({
		bucket: `2026-10-01 0${index}:00:00`,
		avgValue: base + index,
		sumValue: base * index,
		dataPointCount: 10 + index,
	}))

/** Every sparkline slot answered: `failed` types fail, the rest plot their names. */
const sparklinesAnswered = (model: BrowseModel, failed: ReadonlyArray<string> = []): BrowseModel =>
	Arr.reduce(Rec.keys(model.sparklines), model, (current, key) => {
		const isFailed = Arr.some(failed, (type) => Str.includes(`"metricType":"${type}"`)(key))
		const names = Arr.filter(
			Arr.dedupe(Arr.map([...CATALOG, ...MANY], (entry) => entry.metricName)),
			(name) => Str.includes(`"${name}"`)(key),
		)
		return browseStep(
			current,
			BrowseMessage.CompletedFetchSparklines({
				slot: key,
				key,
				result: isFailed
					? Result.fail(FAILURE)
					: Result.succeed(
							Arr.map(names, (metricName, index) => ({
								metricName,
								points: sparkPoints(index + 1),
							})),
						),
			}),
		)
	})

/** The grid with its catalog, the summary, presence, chart runtime and theme in. */
const gridLoaded = (rows: ReadonlyArray<MetricRow>, search: BrowseSearch = {}): BrowseModel => {
	const base = browseWindowed(search)
	return Arr.reduce(
		[
			BrowseMessage.CompletedFetchCatalog({
				key: base.catalog.key ?? "",
				result: Result.succeed(rows),
			}),
			BrowseMessage.CompletedFetchSummary({
				key: base.summary.key ?? "",
				result: Result.succeed(SUMMARY),
			}),
			presence("present"),
			BrowseMessage.CompletedLoadChartRuntime(),
			BrowseMessage.ResolvedThemeColors({ colors: {} }),
		],
		base,
		browseStep,
	)
}

const tableLoaded = (rows: ReadonlyArray<MetricRow>, search: BrowseSearch = {}): BrowseModel => {
	const base = browseWindowed({ ...search, view: "table" })
	return Arr.reduce(
		[
			BrowseMessage.CompletedFetchTable({ key: base.table.key ?? "", result: Result.succeed(rows) }),
			BrowseMessage.CompletedFetchSummary({
				key: base.summary.key ?? "",
				result: Result.succeed(SUMMARY),
			}),
			presence("present"),
		],
		base,
		browseStep,
	)
}

const views = viewsDriver((model: BrowseModel, message: SavedViews.Message) =>
	browseUpdate(model, BrowseMessage.GotSavedViewsMessage({ message }), CONTEXT),
)

describe("metrics browse baselines", () => {
	it("draws every state", async () => {
		const loaded = sparklinesAnswered(gridLoaded(CATALOG))
		const tableRows = tableLoaded(CATALOG)
		const states: ReadonlyArray<readonly [string, BrowseModel]> = [
			["loading", browseWindowed()],
			["grid-loading-sparklines", gridLoaded(CATALOG)],
			["grid-loaded", loaded],
			["grid-sparklines-failed", sparklinesAnswered(gridLoaded(CATALOG), ["gauge"])],
			["grid-load-more", sparklinesAnswered(gridLoaded(MANY))],
			["grid-filtered", sparklinesAnswered(gridLoaded(CATALOG, { q: "http", type: "histogram" }))],
			[
				"grid-failed",
				browseStep(
					browseWindowed(),
					BrowseMessage.CompletedFetchCatalog({
						key: browseWindowed().catalog.key ?? "",
						result: Result.fail(FAILURE),
					}),
				),
			],
			[
				"empty-unknown-presence",
				Arr.reduce(
					[
						BrowseMessage.CompletedFetchCatalog({
							key: browseWindowed().catalog.key ?? "",
							result: Result.succeed([]),
						}),
					],
					browseWindowed(),
					browseStep,
				),
			],
			[
				"never-received",
				Arr.reduce(
					[
						BrowseMessage.CompletedFetchCatalog({
							key: browseWindowed().catalog.key ?? "",
							result: Result.succeed([]),
						}),
						presence("absent"),
					],
					browseWindowed(),
					browseStep,
				),
			],
			["empty-filtered", gridLoaded([], { q: "nomatch" })],
			["table-loading", browseWindowed({ view: "table" })],
			["table-loaded", tableRows],
			["table-focused", browseStep(tableRows, BrowseMessage.PressedListKey({ key: "j" }))],
			[
				"table-load-more",
				tableLoaded(Arr.map(Arr.range(1, 101), (index) => row(`m.${index}`, "gauge"))),
			],
			[
				"table-failed",
				browseStep(
					browseWindowed({ view: "table" }),
					BrowseMessage.CompletedFetchTable({
						key: browseWindowed({ view: "table" }).table.key ?? "",
						result: Result.fail(FAILURE),
					}),
				),
			],
			["table-empty", tableLoaded([])],
			["custom-range", sparklinesAnswered(gridLoaded(CATALOG, { ...WINDOW }))],
			[
				"saved-view",
				views.listed(sparklinesAnswered(gridLoaded(CATALOG, { type: "sum" })), [
					savedView("metrics", "0a", "Counters", { search: { type: "sum" } }),
				]),
			],
		]
		await Promise.all(
			Arr.map(states, async ([name, model]) =>
				expect(await browseHtml(model)).toMatchFileSnapshot(`__parity__/browse-${name}.html`),
			),
		)
	})
})

// Detail

const NAME = "http.server.request.duration"
const detailStep = (model: DetailModel, message: DetailMessage) => detailUpdate(model, message, CONTEXT).model

const detailHtml = (model: DetailModel) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view: detailView,
			viewInputs: { context: CONTEXT },
			toParentMessage: (m) => m,
		}),
	)

const detailWindowed = (search: DetailSearch = {}, metricName = NAME): DetailModel =>
	detailStep(
		detailInit({ metricName, search }, CONTEXT).model,
		DetailMessage.CompletedResolveWindow({ window: WINDOW, nowMs: NOW, mode: "Load" }),
	)

const detailRow = (metricType: string, overrides: Partial<MetricRow> = {}) =>
	row(NAME, metricType, {
		metricUnit: "s",
		metricDescription: "Duration of HTTP server requests.",
		dataPointCount: 2000,
		...overrides,
	})

const MINUTE_A = "2026-10-01T11:00:00.000Z"
const MINUTE_B = "2026-10-01T11:01:00.000Z"

const exemplar = (bucket: string, value: number, traceId: string): MetricExemplarRow => ({
	bucket,
	timestamp: bucket,
	value,
	traceId,
	spanId: `${traceId}-span`,
	serviceName: "checkout-api",
})

const EXEMPLARS: ReadonlyArray<MetricExemplarRow> = [
	exemplar(MINUTE_A, 2.5, "trace-slow"),
	exemplar(MINUTE_A, 0.04, "trace-fast"),
	exemplar(MINUTE_B, 0.3, "trace-mid"),
]

const cell = (bucket: string, lowerBound: number | null, upperBound: number | null, count: number) => ({
	bucket,
	lowerBound,
	upperBound,
	count,
})

const DISTRIBUTION: ReadonlyArray<MetricDistributionRow> = [
	cell(MINUTE_A, null, 0.1, 40),
	cell(MINUTE_A, 1, null, 3),
	cell(MINUTE_B, 0.1, 1, 12),
]

const TIMESERIES = [
	{ bucket: "2026-10-01 11:00:00", value: 0.21 },
	{ bucket: "2026-10-01 11:01:00", value: 0.34 },
	{ bucket: "2026-10-01 11:02:00", value: 0.18 },
]

type DetailAnswers = Readonly<{
	keys?: boolean
	timeseries?: "ok" | "failed"
	breakdown?: "ok" | "failed"
	exemplars?: boolean
	distribution?: boolean
}>

const ALL: DetailAnswers = {
	keys: true,
	timeseries: "ok",
	breakdown: "ok",
	exemplars: true,
	distribution: true,
}

/** The catalog answered with `rows`, then the reads `answers` names. */
const detailLoaded = (
	rows: ReadonlyArray<MetricRow>,
	answers: DetailAnswers = ALL,
	search: DetailSearch = {},
): DetailModel => {
	const base = detailStep(
		detailWindowed(search),
		DetailMessage.CompletedFetchCatalog({
			key: detailWindowed(search).catalog.key ?? "",
			result: Result.succeed(rows),
		}),
	)
	const messages: ReadonlyArray<DetailMessage> = [
		...(answers.keys === true
			? [
					DetailMessage.CompletedFetchAttributeKeys({
						key: base.attributeKeys.key ?? "",
						result: Result.succeed([
							{ attributeKey: "http.route", usageCount: 4100 },
							{ attributeKey: "http.method", usageCount: 3900 },
						]),
					}),
				]
			: []),
		...(answers.timeseries === undefined
			? []
			: [
					DetailMessage.CompletedFetchTimeseries({
						key: base.timeseries.key ?? "",
						result:
							answers.timeseries === "ok" ? Result.succeed(TIMESERIES) : Result.fail(FAILURE),
					}),
				]),
		...(answers.breakdown === undefined
			? []
			: [
					DetailMessage.CompletedFetchBreakdown({
						key: base.breakdown.key ?? "",
						result:
							answers.breakdown === "ok"
								? Result.succeed([
										{ name: "payment-svc", value: 0.171 },
										{ name: "checkout-api", value: 0.092 },
									])
								: Result.fail(FAILURE),
					}),
				]),
		...(answers.exemplars === true
			? [
					DetailMessage.CompletedFetchExemplars({
						key: base.exemplars.key ?? "",
						result: Result.succeed(EXEMPLARS),
					}),
				]
			: []),
		...(answers.distribution === true && base.distribution.key !== null
			? [
					DetailMessage.CompletedFetchDistribution({
						key: base.distribution.key,
						result: Result.succeed({ rows: DISTRIBUTION, bucketSeconds: 60 }),
					}),
				]
			: []),
		DetailMessage.CompletedLoadChartRuntime(),
		DetailMessage.ResolvedThemeColors({ colors: {} }),
	]
	return Arr.reduce(messages, base, detailStep)
}

const HISTOGRAM = [detailRow("histogram"), detailRow("histogram", { serviceName: "payment-svc" })]

describe("metric detail baselines", () => {
	it("draws every state", async () => {
		const histogram = detailLoaded(HISTOGRAM)
		const distribution = detailLoaded(HISTOGRAM, ALL, { display: "distribution" })
		const states: ReadonlyArray<readonly [string, DetailModel]> = [
			["loading", detailWindowed()],
			[
				"failed",
				detailStep(
					detailWindowed(),
					DetailMessage.CompletedFetchCatalog({
						key: detailWindowed().catalog.key ?? "",
						result: Result.fail(FAILURE),
					}),
				),
			],
			["no-data", detailLoaded([], {})],
			["content-loading", detailLoaded(HISTOGRAM, {})],
			["histogram", histogram],
			["sum", detailLoaded([detailRow("sum", { isMonotonic: true })])],
			["gauge", detailLoaded([detailRow("gauge", { metricUnit: "By" })])],
			["chart-failed", detailLoaded(HISTOGRAM, { ...ALL, timeseries: "failed", breakdown: "failed" })],
			["distribution", distribution],
			[
				"where",
				detailLoaded(HISTOGRAM, ALL, {
					where: 'service.name = "checkout-api"',
					bd: "http.route",
					agg: "p95",
				}),
			],
			[
				"where-typing",
				detailStep(histogram, DetailMessage.ChangedWhereInput({ value: "http.route = " })),
			],
			[
				"add-to-dashboard",
				Arr.reduce(
					[
						DetailMessage.GotAddToDashboardMessage({
							message: AddToDashboard.Message.UpdatedDashboards({
								orgId: "org_parity",
								dashboards: [{ id: "d1", name: "Checkout", widgetCount: 3 }],
							}),
						}),
						DetailMessage.ClickedAddToDashboard(),
					],
					histogram,
					detailStep,
				),
			],
			["custom-range", detailLoaded(HISTOGRAM, ALL, { ...WINDOW })],
		]
		await Promise.all(
			Arr.map(states, async ([name, model]) =>
				expect(await detailHtml(model)).toMatchFileSnapshot(`__parity__/detail-${name}.html`),
			),
		)
	})
})
