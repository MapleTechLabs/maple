import { validateCssColor } from "@maple/ui/lib/sanitizers"
import { Number as Num, Array as Arr, Record as Rec, Option, String as Str } from "effect"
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
 * Resolves a threshold colour token or CSS colour to a canvas-safe colour, falling back to
 * `--destructive` if invalid or unresolved. Wraps bare `--token` names in `var(...)` so
 * `validateCssColor` accepts design tokens like `--severity-warn`.
 */
const canvasSafeThresholdColor = (theme: ThemeColors, color: string): string => {
	const fallback = resolveColor(theme, "--destructive")
	const candidate = Str.startsWith("--")(color) ? `var(${color})` : color
	const validated = validateCssColor(candidate)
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
	/** Series names hidden via the interactive legend. */
	hiddenKeys?: ReadonlyArray<string> | undefined
	/** Series name emphasized via legend hover/pin. */
	focusedKey?: string | null | undefined
	/** Short strip layout (e.g. 96px correlation strips): fewer y-axis ticks. */
	compact?: boolean | undefined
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
	stacked: boolean
	hiddenKeys: ReadonlyArray<string>
	focusedKey: string | null
}>

/** Latest finite value per series, scanning backwards so a silent trailing bucket doesn't blank the legend. */
const latestValuesOf = (
	data: ReadonlyArray<Readonly<Record<string, unknown>>>,
	series: ReadonlyArray<string>,
): Readonly<Record<string, number>> =>
	Rec.fromEntries(
		Arr.flatMap(series, (name) => {
			for (let index = Num.decrement(data.length); index >= 0; index = Num.decrement(index)) {
				const value = data[index]?.[name]
				if (typeof value === "number" && Number.isFinite(value)) return [[name, value] as const]
			}
			return []
		}),
	)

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
	const lastValues = latestValuesOf(points.data, points.series)
	const hiddenKeys = options.hiddenKeys ?? []
	const focusedKey = options.focusedKey ?? null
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
			foreground: resolveColor(options.theme, "--foreground"),
		},
		thresholdColor: canvasSafeThresholdColor(options.theme, "--severity-warn"),
		...(hiddenKeys.length > 0 ? { hidden: [...hiddenKeys] } : undefined),
		...(focusedKey !== null ? { focusedKey } : undefined),
		...(options.compact === true ? { compact: true } : undefined),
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
		stacked: options.stacked ?? false,
		hiddenKeys,
		focusedKey,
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
