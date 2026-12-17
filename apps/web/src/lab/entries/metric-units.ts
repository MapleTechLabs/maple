// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { DateTime, Number as Num, Array as Arr, Effect } from "effect"
import { defineNativePage } from "../../island"
import { metricDetailPageSpec } from "../../pages/metrics"
import { type MetricDetailAnswers, metricDetailIslandLayers } from "../../pages/metrics/detail-fixtures"
import { MetricDetailPageNoDeps } from "../../pages/metrics/MetricDetailPage"
import { uncomparedSeries } from "../../pages/metrics/detail-derive"
import type { MetricRow } from "../../pages/metrics/shared"
import { AppRoute } from "../../route"
import type { MetricSearch } from "../../route/search"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/metric-units?item=<state>`: the metric page in the real shell. A `{message}` counter that
// reports running totals and whose top values rank by rate (`counter`), the same counter on a link
// saved with `sum` (`counter-sum`), a `MiBy` gauge grouped by a resource attribute (`memory`),
// a `By/s` gauge beside its previous period (`compare`), and the same when that period's read
// failed (`compare-failed`).

const ITEMS = ["counter", "counter-sum", "memory", "compare", "compare-failed"] as const
type Item = (typeof ITEMS)[number]

const NOW = Date.UTC(2026, 10, 22, 15, 0)
const WINDOW = { startTime: "2026-11-22 14:00:00", endTime: "2026-11-22 15:00:00" }
const MINUTES = 60

const bucketAt = (index: number) =>
	DateTime.formatIso(
		DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(Num.subtract(MINUTES, index), 60_000))),
	)

/** A small deterministic wobble around 1, so a line is not a ruler. */
const wobble = (index: number, salt: number) =>
	Num.sum(
		0.9,
		Num.multiply(
			Num.divideUnsafe(
				Num.increment(Math.sin(Num.sum(Num.multiply(index, 12.9898), Num.multiply(salt, 78.233)))),
				2,
			),
			0.2,
		),
	)

const row = (metricName: string, metricType: string, overrides: Partial<MetricRow>): MetricRow => ({
	metricName,
	metricType,
	serviceName: "checkout-api",
	metricDescription: "",
	metricUnit: "",
	dataPointCount: 10_800,
	firstSeen: "2026-11-21 09:12:00",
	lastSeen: "2026-11-22 15:00:00",
	isMonotonic: false,
	temporalities: [],
	...overrides,
})

const GATEWAY_RATE = row("gateway.network.receive.rate", "gauge", {
	metricUnit: "By/s",
	metricDescription: "Bytes received per second on the gateway's public interface.",
})

const SENT_MESSAGES = row("messaging.client.sent.messages", "sum", {
	metricUnit: "{message}",
	metricDescription: "Number of messages a producer attempted to send to the broker.",
	isMonotonic: true,
	temporalities: ["cumulative"],
})

const METRIC = {
	counter: SENT_MESSAGES,
	"counter-sum": SENT_MESSAGES,
	memory: row("process.runtime.memory.heap", "gauge", {
		metricUnit: "MiBy",
		metricDescription: "Heap in use, as the runtime reports it.",
	}),
	compare: GATEWAY_RATE,
	"compare-failed": GATEWAY_RATE,
} satisfies { readonly [K in Item]: MetricRow }

const SEARCH = {
	counter: {},
	"counter-sum": { agg: "sum" },
	memory: { groupBy: "resource.host.name", bd: "resource.host.name" },
	compare: { compare: "previous_period" },
	"compare-failed": { compare: "previous_period" },
} satisfies { readonly [K in Item]: typeof MetricSearch.Type }

const HOSTS = [
	["web-1", 512],
	["web-2", 624],
	["web-3", 310],
] as const

const line = (level: number, salt: number) =>
	Arr.makeBy(MINUTES, (index) => ({ bucket: bucketAt(index), A: Num.multiply(level, wobble(index, salt)) }))

const TIMESERIES = {
	counter: line(48, 1),
	"counter-sum": line(172_800, 1),
	memory: Arr.makeBy(MINUTES, (index) => ({
		bucket: bucketAt(index),
		"web-1": Num.multiply(512, wobble(index, 2)),
		"web-2": Num.multiply(624, wobble(index, 3)),
		"web-3": Num.multiply(310, wobble(index, 4)),
	})),
	compare: line(3_400_000, 5),
	"compare-failed": line(3_400_000, 5),
}

/** This hour beside the hour before it, which ran a third lower. */
const COMPARED = Arr.makeBy(MINUTES, (index) => ({
	bucket: bucketAt(index),
	A: Num.multiply(3_400_000, wobble(index, 5)),
	"A (prev)": Num.multiply(2_300_000, wobble(index, 6)),
}))

// Every service exports once a second, so a datapoint count cannot tell them apart.
const BY_SERVICE = {
	rate: [
		{ name: "checkout-api", value: 41.2 },
		{ name: "payments-worker", value: 9.6 },
		{ name: "ledger", value: 0.8 },
	],
	count: [
		{ name: "ledger", value: 3600 },
		{ name: "checkout-api", value: 3600 },
		{ name: "payments-worker", value: 3600 },
	],
}

const answersOf = (item: Item): MetricDetailAnswers => ({
	window: { window: WINDOW, nowMs: NOW },
	catalog: () => Effect.succeed([METRIC[item]]),
	attributeKeys: () =>
		Effect.succeed([
			{ attributeKey: "messaging.destination.name", usageCount: 10_800 },
			{ attributeKey: "messaging.operation.name", usageCount: 10_800 },
		]),
	resourceKeys: () =>
		Effect.succeed([
			{ attributeKey: "service.name", usageCount: 10_800 },
			{ attributeKey: "host.name", usageCount: 10_800 },
			{ attributeKey: "k8s.pod.name", usageCount: 7200 },
			{ attributeKey: "deployment.environment.name", usageCount: 10_800 },
		]),
	scopes: () =>
		Effect.succeed([
			{ name: "@opentelemetry/instrumentation-kafkajs", version: "0.7.1", count: 7200 },
			{ name: "io.opentelemetry.kafka-clients-2.6", version: "2.11.0-alpha", count: 3600 },
		]),
	timeseries: ({ comparison }) =>
		Effect.succeed(
			comparison === undefined || (item !== "compare" && item !== "compare-failed")
				? uncomparedSeries(TIMESERIES[item])
				: item === "compare"
					? { rows: COMPARED, previousSeries: ["A (prev)"], comparisonError: null }
					: { ...uncomparedSeries(TIMESERIES[item]), comparisonError: "Query timed out" },
		),
	breakdown: ({ query }) =>
		Effect.succeed(
			item === "memory"
				? Arr.map(HOSTS, ([name, value]) => ({ name, value }))
				: item === "compare" || item === "compare-failed"
					? [{ name: "edge-gateway", value: 3_400_000 }]
					: query.aggregation === "rate"
						? BY_SERVICE.rate
						: BY_SERVICE.count,
		),
	exemplars: () => Effect.succeed([]),
	dashboards: [],
})

export const lab = nativeShellLab("Metric units", {
	path: "/lab/metric-units",
	items: ITEMS,
	route: (item) => AppRoute.Metric({ metricName: METRIC[item].metricName, search: {} }),
	orgId: "org_lab_metric_units",
	page: (item) =>
		defineNativePage(
			"MetricDetail",
			MetricDetailPageNoDeps.pipe(Component.provide(metricDetailIslandLayers(answersOf(item)))),
			{
				...metricDetailPageSpec,
				props: (_route, envelope) => ({
					metricName: METRIC[item].metricName,
					search: SEARCH[item],
					...envelope,
				}),
			},
		),
})
