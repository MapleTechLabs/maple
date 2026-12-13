// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Every check in the window as a bar: its height its duration, its stack its phases. */
import { ceil, floor, log10 } from "@maple/math"
import { bucketTimeScale } from "@maple/views/charts/plot/plot-scales"
import { formatBucketLabel, formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { TONE_COLOR, TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { View } from "effect/ui"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { formatAlertDateTime } from "@maple/web-data/alerts/form-utils"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, DateTime, Array as Arr, Option } from "effect"
import { traceHref } from "../../../kit/uptime/commands"
import { formatMs } from "../../../kit/uptime/derive"
import { CHECK_HEALTH_FILL } from "../../../kit/uptime/view"
import { UptimePanelBody } from "../../../kit/UptimeParts"
import { PHASES } from "./def"
import { UptimeMonitorMessage as Msg } from "./messages"
import type { CheckSample, UptimeWindow } from "./stats"
import { xShare } from "./view-response"
import { type H, PartError, statsOf, type UptimeView, WINDOW_LABEL } from "./view-shared"

type Domain = Readonly<{ startMs: number; endMs: number }>

const share = (ms: number, domain: Domain) => xShare(ms, domain.startMs, domain.endMs)
const yShare = (ms: number, yMax: number): number => Num.ReducerMin.combine(1, Num.divideUnsafe(ms, yMax))

/** 1, 2 or 5 times a power of ten, at or above `value`. */
const niceCeil = (value: number): number => {
	const power = 10 ** floor(log10(Num.ReducerMax.combine(1, value)))
	const step = Option.getOrElse(
		Arr.findFirst([1, 2, 5, 10], (candidate) => Num.multiply(candidate, power) >= value),
		() => 10,
	)
	return Num.multiply(step, power)
}

/** The y range: the checks' p99 with headroom, so one timeout does not flatten the rest; slower checks sit on the top edge. */
const scatterMax = (samples: ReadonlyArray<CheckSample>): number => {
	const sorted = Arr.map(samples, (sample) => sample.durationMs).sort((a, b) => Num.subtract(a, b))
	const p99 =
		sorted[
			Num.ReducerMin.combine(
				Num.decrement(sorted.length),
				Num.decrement(ceil(Num.multiply(sorted.length, 0.99))),
			)
		] ?? 1
	return niceCeil(Num.multiply(p99, 1.15))
}

/** Round clock ticks in the viewer's zone, short labels; the end ones kept inside the plot. */
const scatterTimeTicks = (domain: Domain, window: UptimeWindow, timeZone: string) => {
	const context = {
		rangeMs: Num.subtract(domain.endMs, domain.startMs),
		bucketSeconds: undefined,
		timeZone,
	}
	return Arr.filter(
		Arr.map(
			bucketTimeScale(
				[
					DateTime.toDateUtc(DateTime.makeUnsafe(domain.startMs)),
					DateTime.toDateUtc(DateTime.makeUnsafe(domain.endMs)),
				],
				timeZone,
			).ticks(window === "7d" ? 7 : 4),
			(date) => ({
				share: share(date.getTime(), domain),
				label: formatBucketLabel(date.toISOString(), context, "tick"),
			}),
		),
		(tick) => tick.share >= 0 && tick.share <= 1,
	)
}

const tickAnchor = (at: number): string =>
	at < 0.06 ? "translate-x-0" : at > 0.94 ? "-translate-x-full" : "-translate-x-1/2"

/** A check's bar segments bottom up: its phases when it recorded them, else one bar of its total. */
const barSegments = (sample: CheckSample): ReadonlyArray<{ key: string; ms: number; color: string }> =>
	sample.phases === null
		? [{ key: "total", ms: sample.durationMs, color: "var(--muted-foreground)" }]
		: Arr.filter(
				Arr.map(PHASES, (phase) => ({
					key: phase.key,
					ms: sample.phases?.[phase.key] ?? 0,
					color: `var(${phase.token})`,
				})),
				(segment) => segment.ms > 0,
			)

/** One column per check, its full height a link to its trace; failures red, a check past the axis capped with a caret. */
const CheckBars = (h: H, samples: ReadonlyArray<CheckSample>, domain: Domain, yMax: number) => {
	// Bars thin out as checks pile up, never under a pixel or over 6; the width keeps a 30% gap, so no inset.
	const width = `max(1px, min(6px, ${Num.divideUnsafe(70, Num.ReducerMax.combine(1, samples.length)).toFixed(3)}%))`
	const bar = (sample: CheckSample, index: number) =>
		SelectableRow(h, {
			href: traceHref(sample.traceId),
			isSelected: false,
			className:
				"group absolute inset-y-0 -translate-x-1/2 hover:bg-surface-sunken active:bg-surface-sunken",
		})
			.key(`${sample.traceId}-${index}`)
			.attr("tabindex", "-1")
			.on("pointerenter", Msg.HoveredCheck({ index }))
			.attr(
				"style",
				styleText({ left: `${Num.multiply(share(toEpochMs(sample.at), domain), 100)}%`, width }),
			)
			.children(
				h.span
					.class(
						cn(
							"absolute inset-x-0 bottom-0 flex flex-col-reverse overflow-hidden rounded-t-2xs group-hover:brightness-125",
							!sample.ok && CHECK_HEALTH_FILL.mostlyFailed,
						),
					)
					.attr(
						"style",
						styleText({ height: `${Num.multiply(yShare(sample.durationMs, yMax), 100)}%` }),
					)
					.children(
						sample.ok
							? Arr.map(barSegments(sample), (segment) =>
									h.span
										.key(segment.key)
										.class("block w-full")
										.attr(
											"style",
											styleText({
												flexGrow: String(segment.ms),
												background: segment.color,
											}),
										),
								)
							: [],
					),
				sample.durationMs > yMax &&
					h.span.class(
						cn(
							"absolute -top-1.5 left-1/2 size-0 -translate-x-1/2 border-x-[3px] border-t-[5px] border-x-transparent",
							sample.ok ? "border-t-foreground/60" : "border-t-severity-error",
						),
					),
			)
	return h.div
		.attrs({ "aria-hidden": "true", class: "absolute inset-0" })
		.on("pointerleave", Msg.HoveredCheck({ index: null }))
		.children(Arr.map(samples, bar))
}

const CardRow = (h: H, key: string, color: string, label: string, value: string) =>
	HStack(h, { gap: "4", justify: "between", as: "span" })
		.key(key)
		.children(
			HStack(h, { gap: "1.5", as: "span", className: typographyClass({ tone: "muted" }) }).children(
				h.span
					.class("inline-block size-2 rounded-xs")
					.attr("style", styleText({ background: color })),
				label,
			),
			Typography(h, { numeric: true }).children(value),
		)

/** Phases are often under a millisecond, which whole-ms rounding would show as 0. */
const formatPhaseMs = (ms: number): string => (ms < 10 ? `${ms.toFixed(1)} ms` : formatMs(ms))

/** The hovered check's card: when, what it returned, and where its time went. */
const HoverCard = (h: H, sample: CheckSample, domain: Domain, timeZone: string) => {
	const left = Num.multiply(share(toEpochMs(sample.at), domain), 100)
	const result = sample.statusCode === null ? (sample.ok ? "Passed" : "Failed") : String(sample.statusCode)
	return h.div
		.class(
			cn(
				"pointer-events-none absolute top-1 z-30 flex w-48 flex-col gap-1 rounded-md border bg-popover px-2.5 py-2 text-xs shadow-popup",
				left > 60 ? "-translate-x-full -ml-2" : "ml-2",
			),
		)
		.attr("style", styleText({ left: `${left}%` }))
		.children(
			Typography(h, { tone: "muted" }).children(formatAlertDateTime(sample.at, timeZone)),
			HStack(h, {
				gap: "4",
				align: "center",
				justify: "between",
				as: "span",
				className: "font-medium",
			}).children(
				h.span.class(sample.ok ? TONE_TEXT.info : TONE_TEXT.crit).children(result),
				Typography(h, { numeric: true }).children(formatMs(sample.durationMs)),
			),
			sample.phases !== null &&
				Arr.map(PHASES, (phase) =>
					CardRow(
						h,
						phase.key,
						`var(${phase.token})`,
						phase.label,
						formatPhaseMs(sample.phases?.[phase.key] ?? 0),
					),
				),
			h.span.class("pt-0.5 text-primary").children("Click to open the trace"),
		)
}

const Swatch = (h: H, color: string) =>
	h.span.class("inline-block size-2 rounded-xs").attr("style", styleText({ background: color }))

const LegendItem = (h: H, key: string, swatch: View.Content<Msg>, label: string) =>
	HStack(h, { gap: "1.5", as: "span" }).key(key).children(swatch, label)

const BarsLegend = (h: H, samples: ReadonlyArray<CheckSample>, yMax: number) => {
	const timed = Arr.some(samples, (sample) => sample.ok && sample.phases !== null)
	const untimed = Arr.some(samples, (sample) => sample.ok && sample.phases === null)
	const failed = Arr.some(samples, (sample) => !sample.ok)
	const clipped = Arr.some(samples, (sample) => sample.durationMs > yMax)
	return HStack(h, {
		align: "center",
		wrap: true,
		className: "gap-x-4 gap-y-1 pr-3 pl-16 text-xs text-muted-foreground",
	}).children(
		timed &&
			Arr.map(PHASES, (phase) =>
				LegendItem(h, phase.key, Swatch(h, `var(${phase.token})`), phase.label),
			),
		untimed &&
			LegendItem(
				h,
				"untimed",
				Swatch(h, "var(--muted-foreground)"),
				timed ? "No phases recorded" : "Passed",
			),
		failed && LegendItem(h, "failed", Swatch(h, TONE_COLOR.crit), "Failed"),
		clipped &&
			LegendItem(
				h,
				"clipped",
				h.span.class(
					"inline-block size-0 border-x-[4px] border-t-[6px] border-x-transparent border-t-foreground/60",
				),
				`Slower than ${formatMs(yMax)}`,
			),
		h.span.key("hint").class("ml-auto").children("Click a bar to open its trace"),
	)
}

const Y_TICKS = [0, 0.5, 1] as const

/** The panel, or nothing while the checks load and when the window has none. */
export const ChecksScatterPanel = (h: H, v: UptimeView) => {
	const stats = statsOf(v)
	if (stats === null) return null
	if (stats.samplesFailed)
		return Panel(h).children(
			PanelHeader(h, { title: "Every check" }),
			UptimePanelBody(h).children(PartError(h, "Couldn't load the checks", "py-10")),
		)
	if (stats.samples.length === 0) return null
	const yMax = scatterMax(stats.samples)
	const failed = Arr.filter(stats.samples, (sample) => !sample.ok).length
	// Past the list's limit the axis starts at the oldest check shown, not the window's start.
	const oldest = stats.samples[0]
	const startMs =
		stats.samplesTruncated && oldest !== undefined ? toEpochMs(oldest.at) : stats.windowStartMs
	const domain: Domain = { startMs, endMs: stats.windowEndMs }
	const hover = v.model.hoveredCheck
	const hovered =
		hover === null || hover.windowEndMs !== stats.windowEndMs ? undefined : stats.samples[hover.index]
	return Panel(h).children(
		PanelHeader(h, {
			title: "Every check",
			action: Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
				stats.samplesTruncated
					? `Newest ${formatNumber(stats.samples.length)} checks`
					: `${formatNumber(stats.samples.length)} checks`,
				failed === 0 ? "" : `, ${formatNumber(failed)} failed`,
			),
		}),
		UptimePanelBody(h).children(
			h.div
				.attrs({
					"aria-busy": v.isStatsRefreshing ? "true" : undefined,
					class: cn(vstackClass({ gap: "2" }), refreshingClass(v.isStatsRefreshing)),
				})
				.children(
					HStack(h, { align: "stretch", className: "h-56 pt-2 pr-3" }).children(
						h.div
							.attrs({
								"aria-hidden": "true",
								class: "relative w-16 shrink-0 text-2xs text-muted-foreground tabular-nums",
							})
							.children(
								Arr.map(Y_TICKS, (at) =>
									h.span
										.key(String(at))
										.class("absolute right-2 translate-y-1/2")
										.attr("style", styleText({ bottom: `${Num.multiply(at, 100)}%` }))
										.children(at === 0 ? "0" : formatMs(Num.multiply(yMax, at))),
								),
							),
						h.div
							.attrs({
								role: "img",
								"aria-label": `${stats.samples.length} checks over the ${WINDOW_LABEL[stats.window]}, ${failed} failed`,
								class: "relative min-w-0 flex-1",
							})
							.children(
								Arr.map(Y_TICKS, (at) =>
									h.div
										.key(`grid-${at}`)
										.attrs({
											"aria-hidden": "true",
											class: cn(
												"pointer-events-none absolute inset-x-0 border-t",
												at === 0
													? "border-border"
													: "border-dashed border-border-subtle",
											),
										})
										.attr("style", styleText({ bottom: `${Num.multiply(at, 100)}%` })),
								),
								CheckBars(h, stats.samples, domain, yMax),
								hovered !== undefined && HoverCard(h, hovered, domain, v.timeZone),
							),
					),
					h.div
						.attrs({
							"aria-hidden": "true",
							class: "relative mr-3 ml-16 h-4 font-mono text-2xs text-muted-foreground",
						})
						.children(
							Arr.map(scatterTimeTicks(domain, stats.window, v.timeZone), (tick) =>
								h.span
									.key(tick.label)
									.class(cn("absolute top-0 whitespace-nowrap", tickAnchor(tick.share)))
									.attr("style", styleText({ left: `${Num.multiply(tick.share, 100)}%` }))
									.children(tick.label),
							),
						),
					BarsLegend(h, stats.samples, yMax),
				),
		),
	)
}
