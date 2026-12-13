// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect, String as Str } from "effect"
import { defineNativePage } from "../../island"
import { metricsBrowsePageSpec } from "../../pages/metrics"
import { CATALOG, fixtureSparklines, MANY, metricRow, SUMMARY } from "../../pages/metrics/fixture-data"
import { type MetricsBrowseAnswers, metricsBrowseIslandLayers } from "../../pages/metrics/fixtures"
import { MetricsBrowsePageNoDeps } from "../../pages/metrics/MetricsBrowsePage"
import type { MetricRow } from "../../pages/metrics/shared"
import { AppRoute } from "../../route"
import type { MetricsSearch } from "../../route/search"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/metrics?item=<state>&data=worst`: the metrics explorer (Effect UI) inside the real shell,
// one state at a time, on a fixture catalog. The list answers what the page asks for.

const ITEMS = [
	"grid",
	"grid-paged",
	"table",
	"filtered",
	"empty",
	"never-received",
	"loading",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const SEARCH = {
	grid: {},
	"grid-paged": {},
	table: { view: "table" },
	filtered: { q: "http", type: "histogram" },
	empty: { q: "no-such-metric" },
	"never-received": {},
	loading: {},
	failed: {},
} satisfies { readonly [K in Item]: typeof MetricsSearch.Type }

/** Long names, no units, many services: what a busy collector reports. */
const WORST: ReadonlyArray<MetricRow> = Arr.map(Arr.range(1, 40), (index) =>
	metricRow(
		`k8s.container.ephemeral_storage.request.utilization.by_namespace_and_workload_${index}`,
		Num.remainder(index, 3) === 0 ? "sum" : Num.remainder(index, 3) === 1 ? "gauge" : "histogram",
		{
			serviceName: `payments-reconciliation-worker-eu-central-${index}`,
			metricDescription:
				"The share of the requested ephemeral storage each container uses, reported by the kubelet stats receiver every 30 seconds.",
			dataPointCount: Num.multiply(98_765_432, index),
		},
	),
)

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /internal/query-engine/listMetrics"
				: "The warehouse is down",
		),
	)

const catalogOf = (item: Item, data: LabData): ReadonlyArray<MetricRow> =>
	data === "worst" ? WORST : item === "grid-paged" ? MANY : CATALOG

/** The catalog as the warehouse would answer each read, or the state's stand-in. */
const answersOf = (item: Item, data: LabData): MetricsBrowseAnswers => ({
	list:
		item === "loading"
			? () => Effect.never
			: item === "failed"
				? () => Effect.fail(failure(data))
				: item === "empty" || item === "never-received"
					? () => Effect.succeed([])
					: ({ search, metricType }) =>
							Effect.succeed(
								Arr.filter(
									catalogOf(item, data),
									(row) =>
										(metricType === undefined || row.metricType === metricType) &&
										(search === undefined || Str.includes(search)(row.metricName)),
								),
							),
	summary: () => Effect.succeed(SUMMARY),
	sparklines: ({ metricNames }) => Effect.succeed(fixtureSparklines(metricNames)),
	presence: () =>
		Effect.succeed({
			metrics:
				item === "never-received"
					? { status: "absent", lastSeenMs: null }
					: { status: "present", lastSeenMs: Date.UTC(2026, 9, 1, 11) },
		}),
})

export const lab = nativeShellLab("Metrics", {
	path: "/lab/metrics",
	items: ITEMS,
	route: AppRoute.Metrics({ search: {} }),
	orgId: "org_lab_metrics",
	page: (item, data) =>
		defineNativePage(
			"MetricsBrowse",
			MetricsBrowsePageNoDeps.pipe(Component.provide(metricsBrowseIslandLayers(answersOf(item, data)))),
			{
				...metricsBrowsePageSpec,
				props: (_route, envelope) => ({ search: SEARCH[item], ...envelope }),
			},
		),
})
