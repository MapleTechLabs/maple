// Baselines: the Foldkit metrics pages' HTML per state, written while they still render.
import { OrgId } from "@maple/domain"
import type { MetricDistributionRow, MetricExemplarRow } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import * as AddToDashboard from "../../../page/metrics/detail/add-to-dashboard"
import { Message as DetailMessage } from "../../../page/metrics/detail/message"
import type { Model as DetailModel } from "../../../page/metrics/detail/model"
import {
	init as detailInit,
	update as detailUpdate,
	type Search as DetailSearch,
} from "../../../page/metrics/detail/update"
import { view as detailView } from "../../../page/metrics/detail/view"
import type { MetricRow } from "./shared"
import { metricRow } from "./fixture-data"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const CONTEXT: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const WINDOW = { startTime: "2026-09-30 12:00:00", endTime: "2026-10-01 12:00:00" }
const NOW = Date.UTC(2026, 9, 1, 12)
const FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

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
	metricRow(NAME, metricType, {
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
