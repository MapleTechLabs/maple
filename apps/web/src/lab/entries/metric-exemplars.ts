import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { defineNativePage } from "../../island"
import { metricDetailPageSpec } from "../../pages/metrics"
import { uncomparedSeries } from "../../pages/metrics/detail-derive"
import { type MetricDetailAnswers, metricDetailIslandLayers } from "../../pages/metrics/detail-fixtures"
import { MetricDetailPageNoDeps } from "../../pages/metrics/MetricDetailPage"
import { bucketMs } from "../../pages/metrics/exemplars"
import type { ExemplarArgs } from "../../queries/metric-detail"
import { AppRoute } from "../../route"
import type { MetricSearch } from "../../route/search"
import type { LabData } from "../lab-state"
import {
	EXEMPLARS_CATALOG,
	EXEMPLARS_DISTRIBUTION,
	EXEMPLARS_METRIC,
	EXEMPLARS_NOW,
	EXEMPLARS_ROWS,
	EXEMPLARS_TIMESERIES,
} from "../metric-exemplars-fixture"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/metric-exemplars?item=<state>`: the metric page (Effect UI) for a latency histogram over
// one hour, in the real shell: exemplar dots on the p95 line and the Exemplars table (`line`), the
// bucket heatmap whose cells narrow the table (`distribution`), no exemplars (`empty`), and both
// reads failing (`failed`).

const ITEMS = ["line", "distribution", "empty", "failed", "unapplied", "quiet"] as const
type Item = (typeof ITEMS)[number]

const SEARCH = {
	line: { agg: "p95" },
	distribution: { agg: "p95", display: "distribution" },
	empty: { agg: "p95" },
	failed: { agg: "p95" },
	unapplied: { agg: "p95", where: 'http.route = "/api/users"', step: "abc" },
	quiet: { timePreset: "1h" },
} satisfies { readonly [K in Item]: typeof MetricSearch.Type }

const WINDOW = { startTime: "2026-11-22 14:00:00", endTime: "2026-11-22 15:00:00" }

const failure = (data: LabData) =>
	toLoadFailure(
		data === "worst"
			? "upstream connect error or disconnect/reset before headers. reset reason: connection termination while reading /internal/query-engine/getMetricExemplars"
			: "warehouse unreachable",
	)

/** The fixture's exemplars in a picked cell: its minute and its value range. */
const inCell = (cell: NonNullable<ExemplarArgs["cell"]>) =>
	Arr.filter(
		EXEMPLARS_ROWS,
		(exemplar) =>
			bucketMs(exemplar.bucket) === bucketMs(cell.bucket) &&
			(cell.lowerBound === null || exemplar.value > cell.lowerBound) &&
			(cell.upperBound === null || exemplar.value <= cell.upperBound),
	)

const answersOf = (item: Item, data: LabData): MetricDetailAnswers => ({
	window: { window: WINDOW, nowMs: EXEMPLARS_NOW },
	catalog: () => Effect.succeed(item === "quiet" ? [] : EXEMPLARS_CATALOG),
	attributeKeys: () =>
		Effect.succeed([
			{ attributeKey: "http.route", usageCount: 14_100 },
			{ attributeKey: "http.request.method", usageCount: 14_100 },
		]),
	resourceKeys: () =>
		Effect.succeed([
			{ attributeKey: "service.name", usageCount: 14_100 },
			{ attributeKey: "host.name", usageCount: 14_100 },
			{ attributeKey: "k8s.pod.name", usageCount: 14_100 },
		]),
	scopes: () =>
		Effect.succeed([{ name: "@opentelemetry/instrumentation-http", version: "0.57.1", count: 14_220 }]),
	timeseries: () => Effect.succeed(uncomparedSeries(EXEMPLARS_TIMESERIES)),
	breakdown: () =>
		Effect.succeed([
			{ name: "checkout-api", value: 0.31 },
			{ name: "payments-worker", value: 0.12 },
		]),
	exemplars: ({ cell }) =>
		item === "failed"
			? Effect.fail(failure(data))
			: Effect.succeed(item === "empty" ? [] : cell === undefined ? EXEMPLARS_ROWS : inCell(cell)),
	distribution: () =>
		item === "failed"
			? Effect.fail(failure(data))
			: Effect.succeed({ rows: EXEMPLARS_DISTRIBUTION, bucketSeconds: 60 }),
	dashboards: [],
})

export const lab = nativeShellLab("Metric exemplars", {
	path: "/lab/metric-exemplars",
	items: ITEMS,
	route: AppRoute.Metric({ metricName: EXEMPLARS_METRIC, search: {} }),
	orgId: "org_lab_metric_exemplars",
	page: (item, data) =>
		defineNativePage(
			"MetricDetail",
			MetricDetailPageNoDeps.pipe(Component.provide(metricDetailIslandLayers(answersOf(item, data)))),
			{
				...metricDetailPageSpec,
				props: (_route, envelope) => ({
					metricName: EXEMPLARS_METRIC,
					search: SEARCH[item],
					...envelope,
				}),
			},
		),
})
