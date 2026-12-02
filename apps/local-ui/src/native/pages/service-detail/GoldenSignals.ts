// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The golden signals: the four charts the dashboard's service page opens with (latency,
 * throughput, Apdex, error rate), from the service's entry spans.
 */
import type { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { LATENCY_SERIES } from "@maple/views/charts/fixed-metric-series"
import { resolveColor, type ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { FixedMetricChart } from "@maple/views/kit/charts/FixedMetricChart"
import { FixedMetricLegend, latencySeries } from "@maple/views/kit/charts/FixedMetricLegend"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { Heading } from "@maple/views/kit/Heading"
import { Array as Arr, Record as Rec } from "effect"
import { fillGoldenSignals } from "../../../lib/golden-signals"
import type { ChartWindow } from "../../../lib/time"
import { type LocalServiceDetailModel, LocalServiceDetailMessage } from "./def"
import type { GoldenSignalRow } from "./fetch"

type H = Html.H<LocalServiceDetailMessage>

const GOLDEN_CHART_CLASS = "h-44 w-full"

type Kind = "Latency" | "Throughput" | "Apdex" | "ErrorRate"

const TILES: ReadonlyArray<
	Readonly<{ id: string; kind: Kind; title: string; ariaLabel: string; gradientPrefix: string }>
> = [
	{
		id: "latency",
		kind: "Latency",
		title: "Latency",
		ariaLabel: "Latency percentiles",
		gradientPrefix: "latency",
	},
	{
		id: "throughput",
		kind: "Throughput",
		title: "Throughput",
		ariaLabel: "Throughput",
		gradientPrefix: "throughput",
	},
	{ id: "apdex", kind: "Apdex", title: "Apdex", ariaLabel: "Apdex score", gradientPrefix: "apdex" },
	{
		id: "error-rate",
		kind: "ErrorRate",
		title: "Error rate",
		ariaLabel: "Error rate",
		gradientPrefix: "errorRate",
	},
]

const colorsOf = (kind: Kind, theme: ThemeColors): Readonly<Record<string, string>> => {
	const chrome = {
		border: resolveColor(theme, "--border"),
		background: resolveColor(theme, "--background"),
	}
	if (kind === "Latency")
		return {
			...chrome,
			...Rec.fromEntries(
				Arr.map(LATENCY_SERIES, (entry) => [entry.key, resolveColor(theme, entry.token)]),
			),
		}
	if (kind === "Throughput")
		return {
			...chrome,
			throughput: resolveColor(theme, "--chart-throughput"),
			error: resolveColor(theme, "--chart-error"),
		}
	if (kind === "Apdex") return { ...chrome, apdexScore: resolveColor(theme, "--chart-apdex") }
	return { ...chrome, errorRate: resolveColor(theme, "--chart-error") }
}

export type ChartContext = Readonly<{ theme: ThemeColors; nowMs: number }>

const TileChart = (
	h: H,
	model: LocalServiceDetailModel,
	tile: (typeof TILES)[number],
	rows: ReadonlyArray<Readonly<Record<string, string | number>>>,
	context: ChartContext,
) =>
	FixedMetricChart(h, {
		model: model.charts[tile.id] ?? Chart.init(),
		onMessage: (message) => LocalServiceDetailMessage.GotChartMessage({ chartId: tile.id, message }),
		chartId: tile.id,
		ariaLabel: tile.ariaLabel,
		className: GOLDEN_CHART_CLASS,
		spec: ChartSpec.FixedMetric({
			chart: tile.kind,
			rows,
			colors: colorsOf(tile.kind, context.theme),
			perSecond: tile.kind === "Throughput",
			timeZone: null,
			nowMs: context.nowMs,
			gradientPrefix: tile.gradientPrefix,
			showTooltip: true,
		}),
		legend: tile.kind === "Latency" ? FixedMetricLegend(h, latencySeries(context.theme)) : undefined,
	})

/** Pending (or the chart runtime and theme not ready yet) draws the area skeleton in each tile. */
export const GoldenSignals = (
	h: H,
	model: LocalServiceDetailModel,
	rows: ReadonlyArray<GoldenSignalRow>,
	window: ChartWindow,
	isPending: boolean,
	context: ChartContext | null,
) => {
	const points = Arr.map(fillGoldenSignals(rows, window), (point) => ({ ...point }))
	return h.section.class("grid gap-3 md:grid-cols-2").children(
		Arr.map(TILES, (tile) =>
			h.div
				.key(tile.title)
				.class("space-y-2 rounded-md border p-3")
				.children(
					Heading(h, { level: 3, variant: "subsection" }).children(tile.title),
					isPending || context === null
						? ChartSkeleton(h, "area", GOLDEN_CHART_CLASS)
						: TileChart(h, model, tile, points, context),
				),
		),
	)
}
