// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The infra chart cards (`SeriesLegend`, `HostSeriesSummary`, `K8sChart`) and the correlation panel's
// reads: one per chart, keyed by its request, a failure shown in its card.
import { Html } from "effect/ui/html"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { infraMetricModel } from "@maple/views/charts/infra-metric-chart"
import { asChartUnit } from "@maple/views/charts/definitions/infra-metric"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Chart from "@maple/views/kit/charts/Chart"
import { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { componentHtml, effectUiHtml } from "@maple/views/testing/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { getActiveInfraCorrelations } from "./infra-correlation/correlations"
import { requestsOf } from "./infra-correlation/update"
import type { SeriesData } from "./series"
import { ReadCorrelationSeries } from "../queries/infra-correlation"
import { HostSeriesSummary, K8sChart } from "./InfraCharts"
import { CorrelationChart, type CorrelationChartProps } from "./InfraCorrelationPanel"
import { SeriesLegend } from "./SeriesLegend"

const SERIES: SeriesData = {
	unit: "percent",
	rows: Arr.flatMap(["2026-10-01 12:00:00", "2026-10-01 12:01:00"], (bucket) => [
		{ bucket, attributeValue: "user", value: 0.42 },
		{ bucket, attributeValue: "a-rather-long-series-name-that-cuts", value: 0.13 },
	]),
}
const FAILURE = { ...toLoadFailure("boom"), message: "node series down" }

describe("series legend", () => {
	it("renders swatches, labels, values and the overflow count", async () => {
		const items = [
			{ key: "a", label: "user", color: "var(--chart-1)", value: "42%" },
			{
				key: "b",
				label: "system",
				title: "system",
				color: "var(--chart-2)",
				value: 3,
				swatch: "line" as const,
			},
			{ key: "c", label: "idle", color: "var(--chart-3)", swatch: "dashed" as const },
			{ key: "d", label: "steal", color: "var(--chart-4)", swatch: "dot" as const },
			{ key: "e", value: "1" },
		]
		const html = await effectUiHtml((h) => SeriesLegend(h, { items, maxItems: 4, className: "px-3" }))
		expect(html).toContain("user")
		expect(html).toContain("42%")
		expect(html).toContain("+1")
	})

	it("renders host series summary for long names", async () => {
		const { info } = infraMetricModel({
			rows: SERIES.rows,
			unit: asChartUnit(SERIES.unit),
			gradientPrefix: "infra-host-cpu",
			theme: {},
			timeZone: "UTC",
		})
		const html = await effectUiHtml((h) => HostSeriesSummary(h)(info))
		expect(html).toContain("user")
		expect(html).toContain("a-rather-long-series-name-that-cuts")
	})
})

/** Draws the card for a read as a page would at that moment. */
const CardProbe = Html.component({
	name: "K8sCardProbe",
	props: Schema.Struct({
		series: Schema.Any,
		title: Schema.NullOr(Schema.String),
		theme: Schema.NullOr(ThemeColors),
	}),
	model: Schema.Struct({}),
	message: Schema.Unknown,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		K8sChart(h, {
			model: Chart.init(),
			onMessage: (message) => message,
			series: h.props.series,
			chartId: "pod-cpu_usage",
			seriesLabel: "CPU usage",
			showThreshold: true,
			linkedChartId: "pod-cpu_usage",
			title: h.props.title ?? undefined,
			theme: h.props.theme,
			runtime: ChartRuntime.Ready(),
			timeZone: "UTC",
		}),
})

describe("kubernetes chart card", () => {
	it("renders skeleton while loading or waiting on theme, failure message on error, and title when loaded", async () => {
		const loading = await componentHtml(
			CardProbe,
			{ series: AsyncResult.initial(), title: null, theme: {} },
			Layer.empty,
		)
		expect(loading).toContain('data-slot="chart-skeleton"')

		const failed = await componentHtml(
			CardProbe,
			{ series: AsyncResult.fail(FAILURE), title: null, theme: {} },
			Layer.empty,
		)
		expect(failed).toContain("node series down")

		const noTheme = await componentHtml(
			CardProbe,
			{ series: AsyncResult.success(SERIES), title: null, theme: null },
			Layer.empty,
		)
		expect(noTheme).toContain('data-slot="chart-skeleton"')

		const loaded = await componentHtml(
			CardProbe,
			{ series: AsyncResult.success(SERIES), title: "CPU", theme: {} },
			Layer.empty,
		)
		expect(loaded).toContain("CPU")
		expect(loaded).not.toContain('data-slot="chart-skeleton"')
	})
})

const POD = {
	"k8s.pod.name": "payment-svc-7f9c-p0",
	"k8s.namespace.name": "shop",
	"k8s.node.name": "ip-10-0-12-84",
}
const WINDOW = { startTime: "2026-10-01 11:45:00", endTime: "2026-10-01 12:15:00" }
const requests = requestsOf(getActiveInfraCorrelations({ ...POD }), WINDOW)

const chartProps = (index: number, look: "k8s" | "host" = "k8s"): CorrelationChartProps => {
	const entry = requests[index]
	return {
		orgId: "org_acme",
		chartId: entry?.chartId ?? "",
		request: entry?.request ?? null,
		look,
		label: "CPU",
		isStacked: false,
		theme: {},
		runtime: ChartRuntime.Ready(),
		timeZone: "UTC",
	}
}

describe("infra correlation reads", () => {
	it("a pod record reads the pod's and its node's three charts, each over the panel's window", () => {
		expect(Arr.map(requests, ({ chartId }) => chartId)).toEqual([
			"pod-cpu_usage",
			"pod-cpu_limit",
			"pod-memory_limit",
			"node-cpu_usage",
			"node-cpu_utilization",
			"node-memory_utilization",
		])
		expect(
			Arr.every(
				requests,
				({ request }) =>
					request.startTime === WINDOW.startTime &&
					request.endTime === WINDOW.endTime &&
					request.bucketSeconds === 60,
			),
		).toBe(true)
	})

	it("an answer for another chart's request is never drawn", async () => {
		const asked: Array<string> = []
		const layer = ReadCorrelationSeries.toLayer(({ request }) => {
			asked.push(`${request._tag}-${request.metric}`)
			// Only the pod's read answers; the node's is still out.
			return request._tag === "pod" ? Effect.succeed(SERIES) : Effect.never
		})
		const node = await componentHtml(CorrelationChart, chartProps(3), layer)
		expect(asked).toEqual(["node-cpu_usage"])
		expect(node).toContain('data-slot="chart-skeleton"')
		expect(node).not.toContain("data-chart-spec")
		// Before the window resolves a chart reads nothing.
		const waiting = await componentHtml(CorrelationChart, { ...chartProps(0), request: null }, layer)
		expect(waiting).toContain('data-slot="chart-skeleton"')
		expect(asked).toEqual(["node-cpu_usage"])
	})

	it("a failed read shows its message in the card, Kubernetes or host", async () => {
		const layer = ReadCorrelationSeries.toLayer(() => Effect.fail(FAILURE))
		for (const look of ["k8s", "host"] as const) {
			const html = await componentHtml(CorrelationChart, chartProps(3, look), layer)
			expect(html).toContain("node series down")
		}
	})
})
