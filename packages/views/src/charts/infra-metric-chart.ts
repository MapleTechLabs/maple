import { validateCssColor } from "@maple/ui/lib/sanitizers"
import { Number as Num, Array as Arr, Record as Rec, Option } from "effect"
import type { ChartSpec } from "./chart-spec"
import { infraPoints, labelFor } from "./definitions/infra-metric"
import type { ChartEventMarker } from "./event-marker-spec"
import { type ChartUnit, type LongRow, seriesColorTokens } from "./infra-metric-series"
import type { ChartAbsolute } from "../lib/infra-chart-units"
import { resolveColor, type ThemeColors } from "./theme-colors"

// The infra metric chart: the spec
// with every colour resolved, the header's series info, the linked-cursor marker and overlay, and the
// plot box. Embed `view` (a built spec) or `metricView` (rows) with `h.submodel`.

export const INFRA_METRIC_CHART_HEIGHT = 220
/** The empty-chart message. */
export const CHART_EMPTY_MESSAGE = "No data for this metric in this window"

export type InfraMetricSpec = Extract<ChartSpec, { readonly _tag: "InfraMetric" }>

/**
 * `canvasSafeThresholdColor` (plot/threshold-rules.ts): a bare `--token` is not a CSS colour, so the
 * 80% rule's `--severity-warn` falls back to `--destructive`.
 */
const canvasSafeThresholdColor = (theme: ThemeColors, color: string): string => {
	const fallback = resolveColor(theme, "--destructive")
	const validated = validateCssColor(color)
	if (validated === null) return fallback
	const resolved = resolveColor(theme, validated, fallback)
	return /var\(|currentcolor/i.test(resolved) ? fallback : resolved
}

export type InfraMetricOptions = Readonly<{
	rows: ReadonlyArray<LongRow>
	unit: ChartUnit
	seriesLabel?: string | undefined
	stacked?: boolean | undefined
	/** What a percent chart's shares are of; tooltips and legends then add the figure. */
	absolute?: ChartAbsolute | undefined
	showThreshold?: boolean | undefined
	xDomain?: ReadonlyArray<string> | undefined
	gaps?: boolean | undefined
	/** Fixed colours (tokens or literals) for series the name hash cannot see. */
	seriesColors?: Readonly<Record<string, string>> | undefined
	theme: ThemeColors
	timeZone: string
	gradientPrefix: string
	/** Deploys, drawn on every strip at the same instant. */
	markers?: ReadonlyArray<ChartEventMarker> | undefined
}>

export type InfraSeriesInfo = Readonly<{
	series: ReadonlyArray<string>
	colors: ReadonlyMap<string, string>
	lastValues: Readonly<Record<string, number>>
	labelFor: (name: string) => string
	unit: ChartUnit
	absolute: ChartAbsolute | undefined
}>

/** The spec the Mount builds the definition from, and the header's series info. */
export const infraMetricModel = (options: InfraMetricOptions) => {
	const points = infraPoints({
		rows: options.rows,
		gaps: options.gaps ?? false,
		xDomain: options.xDomain ?? null,
	})
	const tokens = seriesColorTokens(points.series)
	const colors = new Map(
		Arr.map(points.series, (name) => [
			name,
			resolveColor(options.theme, options.seriesColors?.[name] ?? tokens.get(name) ?? "--border"),
		]),
	)
	const latest = points.data[Num.decrement(points.data.length)]
	const lastValues = Rec.fromEntries(
		Arr.flatMap(points.series, (name) => {
			const value = latest?.[name]
			return typeof value === "number" ? [[name, value]] : []
		}),
	)
	const spec: InfraMetricSpec = {
		_tag: "InfraMetric",
		rows: options.rows,
		unit: options.unit,
		seriesLabel: options.seriesLabel ?? null,
		...Option.match(Option.fromUndefinedOr(options.absolute), {
			onNone: () => undefined,
			onSome: (absolute) => ({ absolute }),
		}),
		stacked: options.stacked ?? false,
		showThreshold: options.showThreshold ?? false,
		xDomain: options.xDomain ?? null,
		gaps: options.gaps ?? false,
		colors: Rec.fromEntries(colors),
		chrome: {
			border: resolveColor(options.theme, "--border"),
			background: resolveColor(options.theme, "--background"),
		},
		thresholdColor: canvasSafeThresholdColor(options.theme, "--severity-warn"),
		gradientPrefix: options.gradientPrefix,
		timeZone: options.timeZone,
		markers: options.markers ?? [],
		markerColors: {
			neutral: resolveColor(options.theme, "--muted-foreground"),
			warn: resolveColor(options.theme, "--severity-warn"),
			crit: resolveColor(options.theme, "--severity-error"),
			label: resolveColor(options.theme, "--muted-foreground"),
		},
	}
	const info: InfraSeriesInfo = {
		series: points.series,
		colors,
		lastValues,
		labelFor: labelFor(options.seriesLabel ?? null),
		unit: options.unit,
		absolute: options.absolute,
	}
	return { spec, info }
}

export const infraMetricSpec = (options: InfraMetricOptions): InfraMetricSpec =>
	infraMetricModel(options).spec

export interface InfraMetricChartInputs {
	readonly chartId: string
	readonly spec: InfraMetricSpec
	readonly linkedChartId?: string | undefined
	readonly isWaiting?: boolean | undefined
	/** The plot's height, and the empty state's (else it fills its plot area). */
	readonly height?: number | undefined
	/** The surrounding `chartPlotArea`'s height. */
	readonly plotAreaHeight?: number | undefined
	readonly className?: string | undefined
	readonly reportPlot?: boolean | undefined
}
