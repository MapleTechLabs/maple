// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import type { AlertCheckDocument } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { TONE_COLOR, TONE_FILL } from "@maple/ui/lib/tone"
import { normalizeTimestampInput } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import type { Band } from "@maple/web-data/alerts/chart-series"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, DateTime, Array as Arr, Option } from "effect"
import { SeriesLegend } from "./SeriesLegend"

// The rule chart's rail (Effect UI), as `page/alerts/shared/rule-chart`: evaluations as discrete
// cells, incidents as a continuous bar, and the checks' totals.

export const Y_AXIS_WIDTH = 72
export const PLOT_RIGHT = 28
export const RAIL_CELLS = 60

type RailStatus = "breached" | "error" | "skipped" | "healthy" | "empty"
const RAIL_COLOR = {
	breached: TONE_FILL.crit,
	error: TONE_FILL.warn,
	skipped: "bg-foreground-faint",
	healthy: "bg-chart-apdex/70",
	empty: "bg-surface-sunken",
} satisfies Readonly<Record<RailStatus, string>>

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value)

/** One rail cell's tally once its checks are folded in. */
type RailBucket = Readonly<{
	breached: number
	healthy: number
	skipped: number
	noData: number
	fewSamples: number
	errored: number
	opened: boolean
	errorMessage: string | null
}>

const EMPTY: RailBucket = {
	breached: 0,
	healthy: 0,
	skipped: 0,
	noData: 0,
	fewSamples: 0,
	errored: 0,
	opened: false,
	errorMessage: null,
}

/** " (2 no data, 1 too few samples)", or nothing when no skip carries a reason. */
const skipDetail = (bucket: RailBucket): string => {
	const parts = Arr.filter(
		[
			bucket.noData > 0 ? `${bucket.noData} no data` : null,
			bucket.fewSamples > 0 ? `${bucket.fewSamples} too few samples` : null,
		],
		(part) => part !== null,
	)
	return parts.length === 0 ? "" : ` (${Arr.join(parts, ", ")})`
}

const withCheck = (bucket: RailBucket, check: AlertCheckDocument): RailBucket => {
	const counted: RailBucket =
		check.status === "breached"
			? { ...bucket, breached: Num.increment(bucket.breached) }
			: check.status === "healthy"
				? { ...bucket, healthy: Num.increment(bucket.healthy) }
				: check.status === "error"
					? {
							...bucket,
							errored: Num.increment(bucket.errored),
							errorMessage: bucket.errorMessage ?? check.errorMessage ?? null,
						}
					: {
							...bucket,
							skipped: Num.increment(bucket.skipped),
							noData: Num.sum(bucket.noData, check.skipReason === "no_data" ? 1 : 0),
							fewSamples: Num.sum(
								bucket.fewSamples,
								check.skipReason === "below_min_samples" ? 1 : 0,
							),
						}
	return check.incidentTransition === "opened" ? { ...counted, opened: true } : counted
}

export type RailInputs<M> = Readonly<{
	checks: ReadonlyArray<AlertCheckDocument>
	domain: Readonly<{ min: number; max: number }>
	incidentBands: ReadonlyArray<Band & { readonly open: boolean }>
	formatTime: (value: number, mode: "tick" | "tooltip") => string
	selectedBucket?: number | null | undefined
	/** The cells are buttons when set. */
	onSelectBucket?: ((index: number | null) => M) | undefined
	railCoverage?: string | undefined
}>

const cellsOf = <M>(inputs: RailInputs<M>) => {
	const { domain } = inputs
	const range = Num.ReducerMax.combine(1, Num.subtract(domain.max, domain.min))
	const buckets = Arr.reduce(inputs.checks, Arr.replicate(EMPTY, RAIL_CELLS), (acc, check) => {
		const t =
			Option.getOrUndefined(DateTime.make(normalizeTimestampInput(check.timestamp)))
				?.epochMilliseconds ?? Number.NaN
		if (!Number.isFinite(t)) return acc
		const index = floor(Num.multiply(Num.divideUnsafe(Num.subtract(t, domain.min), range), RAIL_CELLS))
		return index < 0 || index >= RAIL_CELLS
			? acc
			: Option.getOrElse(
					Arr.modify(acc, index, (bucket) => withCheck(bucket, check)),
					() => acc,
				)
	})
	return Arr.map(buckets, (bucket, i) => {
		const total = Num.sum(
			Num.sum(Num.sum(bucket.breached, bucket.healthy), bucket.skipped),
			bucket.errored,
		)
		const status: RailStatus =
			total === 0
				? "empty"
				: bucket.errored > 0
					? "error"
					: bucket.breached > 0
						? "breached"
						: bucket.healthy > 0
							? "healthy"
							: "skipped"
		const start = Num.sum(domain.min, Num.multiply(Num.divideUnsafe(i, RAIL_CELLS), range))
		const end = Num.sum(domain.min, Num.multiply(Num.divideUnsafe(Num.increment(i), RAIL_CELLS), range))
		const counts = Arr.join(
			Arr.filter(
				[
					bucket.errored > 0 ? `${bucket.errored} failed` : null,
					bucket.breached > 0 ? `${bucket.breached} breached` : null,
					bucket.healthy > 0 ? `${bucket.healthy} healthy` : null,
					bucket.skipped > 0 ? `${bucket.skipped} skipped${skipDetail(bucket)}` : null,
				],
				(part) => part !== null,
			),
			", ",
		)
		const window = `${inputs.formatTime(start, "tick")} – ${inputs.formatTime(end, "tick")}`
		const title =
			total === 0
				? `${window} · no checks`
				: `${window} · ${counts}${bucket.opened ? " · incident opened" : ""}${bucket.errorMessage != null ? ` · ${bucket.errorMessage}` : ""}`
		return { status, opened: bucket.opened, title }
	})
}

const totalsOf = (checks: ReadonlyArray<AlertCheckDocument>) =>
	Arr.reduce(checks, { breached: 0, healthy: 0, skipped: 0, errored: 0 }, (acc, check) =>
		check.status === "breached"
			? { ...acc, breached: Num.increment(acc.breached) }
			: check.status === "healthy"
				? { ...acc, healthy: Num.increment(acc.healthy) }
				: check.status === "error"
					? { ...acc, errored: Num.increment(acc.errored) }
					: { ...acc, skipped: Num.increment(acc.skipped) },
	)

const gutter = <M>(h: Html.H<M>, label: string) =>
	Eyebrow(h, { className: "shrink-0 pr-3 text-right" }, [label]).attr(
		"style",
		styleText({ width: `${Y_AXIS_WIDTH}px` }),
	)

/** Evaluations as cells over the chart's window, incidents as a bar, and the checks' totals. */
export const RuleChartRail = <M>(h: Html.H<M>, inputs: RailInputs<M>) => {
	const { domain } = inputs
	const range = Num.ReducerMax.combine(1, Num.subtract(domain.max, domain.min))
	const totals = totalsOf(inputs.checks)
	const selected = inputs.selectedBucket ?? null
	const onSelect = inputs.onSelectBucket
	const cells = Arr.map(cellsOf(inputs), (cell, i) => {
		const isSelected = selected === i
		const button = Pressable(h, {
			label: cell.title,
			isSelected,
			isDisabled: onSelect === undefined,
			// A read-only rail keeps its colours: no dimming, no pointer.
			className: cn(
				"h-full flex-1 rounded-2xs p-0 disabled:cursor-default disabled:opacity-100",
				RAIL_COLOR[cell.status],
				cell.opened && "ring-1 ring-inset ring-severity-error",
				isSelected && "ring-2 ring-foreground ring-offset-0",
			),
		}).attr("title", cell.title)
		return onSelect === undefined ? button : button.on("click", onSelect(isSelected ? null : i))
	})
	const spans = Arr.map(inputs.incidentBands, (band) =>
		h.div.attrs({
			class: cn("absolute inset-y-0 rounded-2xs bg-severity-error", !band.open && "opacity-60"),
			style: styleText({
				left: `${Num.multiply(clamp01(Num.divideUnsafe(Num.subtract(band.x1, domain.min), range)), 100).toFixed(4)}%`,
				width: `${Num.multiply(clamp01(Num.divideUnsafe(Num.subtract(Num.ReducerMax.combine(band.x2, band.x1), band.x1), range)), 100).toFixed(4)}%`,
			}),
		}),
	)
	return h.div
		.attrs({ class: "space-y-1.5 pt-1", style: styleText({ "padding-right": `${PLOT_RIGHT}px` }) })
		.children(
			HStack(h, { align: "center" }).children(
				gutter(h, "Eval"),
				HStack(h, { align: "stretch", grow: true, className: "h-3.5 gap-px" }).children(cells),
			),
			HStack(h, { align: "center" }).children(
				gutter(h, "Incident"),
				h.div.class("relative h-1 flex-1 rounded-2xs bg-surface-strong").children(spans),
			),
			HStack(h, {
				align: "center",
				justify: "between",
				wrap: true,
				className: "gap-x-4 gap-y-1 pt-0.5 text-2xs text-muted-foreground",
			})
				.attr("style", styleText({ "padding-left": `${Y_AXIS_WIDTH}px` }))
				.children(
					SeriesLegend(h, {
						className: "justify-start",
						items: [
							{
								key: "healthy",
								label: "Healthy",
								value: totals.healthy,
								color: "color-mix(in oklab, var(--color-chart-apdex) 70%, transparent)",
							},
							{
								key: "breached",
								label: "Breached",
								value: totals.breached,
								color: TONE_COLOR.crit,
							},
							...(totals.errored > 0
								? [
										{
											key: "errored",
											label: "Failed",
											value: totals.errored,
											color: TONE_COLOR.warn,
										},
									]
								: []),
							...(totals.skipped > 0
								? [
										{
											key: "skipped",
											label: "Skipped",
											value: totals.skipped,
											color: "color-mix(in oklab, var(--color-muted-foreground) 30%, transparent)",
										},
									]
								: []),
						],
					}),
					inputs.railCoverage !== undefined && h.span.children(inputs.railCoverage),
				),
		)
}
