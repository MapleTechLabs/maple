/** The Overview's impact strip and signals card, as the Foldkit page's `view-sections` drew them. */
import type { V2Investigation } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatDuration, formatErrorRate, formatLatency, formatNumber, pluralize } from "@maple/ui/lib/format"
import { SEVERITY_COLORS } from "@maple/ui/lib/severity"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { TextLink } from "@maple/views/kit/TextLink"
import { Panel } from "@maple/views/kit/Panel"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { signalWindowOf } from "@maple/web-data/investigations/signal-window"
import { AppRoute, hrefOf } from "../../../route"
import { busiestRowOf, type OverviewRow, servicesTouched, signalServiceOf } from "./derive"
import type { LogBucket } from "./queries"

type Content<M> = View.Content<M> | string

export type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** A read as the Foldkit page's `AsyncData` read it: none yet, failed, or its value. */
export const matchRead = <A, B>(
	result: Read<A>,
	cases: Readonly<{ onEmpty: () => B; onFailure: (failure: LoadFailure) => B; onData: (value: A) => B }>,
): B =>
	AsyncResult.isSuccess(result)
		? cases.onData(result.value)
		: AsyncResult.isFailure(result)
			? Option.match(AsyncResult.error(result), {
					onNone: cases.onEmpty,
					onSome: cases.onFailure,
				})
			: cases.onEmpty()

const STRIP = Arr.join(
	[
		"grid shrink-0 gap-y-5 px-1",
		"grid-cols-2 @4xl/page:grid-cols-4",
		"[&>*]:border-l [&>*]:pl-6",
		"[&>*:nth-child(odd)]:border-l-0 [&>*:nth-child(odd)]:pl-0",
		"@4xl/page:[&>*:nth-child(odd)]:border-l @4xl/page:[&>*:nth-child(odd)]:pl-6",
		"@4xl/page:[&>*:first-child]:border-l-0 @4xl/page:[&>*:first-child]:pl-0",
	],
	" ",
)

const FactLane = <M>(h: Html.H<M>, label: string, children: ReadonlyArray<Content<M>>) =>
	VStack(h, { gap: "1.5", shrink: true }).children(
		Eyebrow(h, {}, [label]),
		Typography(h, { size: "sm", as: "div", className: "min-w-0" }).children(children),
	)

const incidentWindow = <M>(
	h: Html.H<M>,
	snapshot: V2Investigation["snapshot"],
	timeZone: string,
): ReadonlyArray<Content<M>> => {
	const startedAt = snapshot.incidentStartedAt
	if (!startedAt) return ["Not recorded"]
	const startMs = toEpochMs(startedAt)
	if (!Number.isFinite(startMs)) return ["Not recorded"]
	const at = (epochMs: number) =>
		Timestamp(h, { value: epochMs, timeZone, label: formatTimeInTimezone(epochMs, { timeZone }) })
	const endedAt = snapshot.incidentEndedAt
	if (!endedAt) return [at(startMs), " → ongoing"]
	const endMs = toEpochMs(endedAt)
	if (!Number.isFinite(endMs) || endMs < startMs) return [at(startMs), " → ongoing"]
	return [at(startMs), " → ", at(endMs), ` · ${formatDuration(Num.subtract(endMs, startMs))}`]
}

/** Scope, services, window and blast radius in ruled lanes. */
export const ImpactStrip = <M>(h: Html.H<M>, investigation: V2Investigation, timeZone: string) => {
	const { report, snapshot } = investigation
	const isSettled = investigation.status !== "investigating"
	const services = servicesTouched(investigation)
	const occurrences = snapshot.occurrenceCount
	return h.div.class(STRIP).children(
		FactLane(h, "Affected scope", [
			Typography(h, { tone: "foreground" }).children(
				Option.getOrElse(
					Option.filter(
						Option.map(Option.fromNullishOr(report?.affectedScope), Str.trim),
						(scope) => scope !== "",
					),
					() => (isSettled ? "Not determined" : "Not yet determined"),
				),
			),
		]),
		FactLane(h, "Services touched", [
			services.length === 0
				? Typography(h, { tone: "muted" }).children("None recorded")
				: HStack(h, {
						align: "center",
						wrap: true,
						as: "span",
						className: "gap-x-3 gap-y-1.5",
					}).children(
						Arr.map(services, (service) =>
							ServiceLabel(h, {
								serviceName: service,
								dot: "sm",
								tone: "foreground",
								truncate: "none",
							}).key(service),
						),
					),
		]),
		FactLane(h, "Incident window", [
			Typography(h, { tone: "foreground", numeric: true }).children(
				incidentWindow(h, snapshot, timeZone),
			),
		]),
		occurrences != null && Number.isFinite(occurrences)
			? FactLane(h, "Blast radius", [
					Typography(h, { tone: "foreground" }).children(
						Typography(h, { numeric: true }).children(formatNumber(occurrences)),
						" ",
						Typography(h, { tone: "muted" }).children(pluralize(occurrences, "event")),
					),
				])
			: null,
	)
}

const RowLabel = <M>(h: Html.H<M>, label: string) => Eyebrow(h, { className: "w-14 shrink-0" }, [label])

const Figure = <M>(h: Html.H<M>, value: string, unit: string, tone?: string) =>
	HStack(h, { gap: "1.5", align: "baseline", as: "span" }).children(
		h.span.class(cn("text-base text-foreground tabular-nums", tone)).children(value),
		Typography(h, { size: "xs", tone: "muted" }).children(unit),
	)

const RowSkeleton = <M>(h: Html.H<M>, label: string, height: string) =>
	HStack(h, { gap: "4" }).children(
		RowLabel(h, label),
		Skeleton(h, { className: cn("flex-1 rounded-md", height) }),
	)

const RowNote = <M>(h: Html.H<M>, label: string, note: string) =>
	HStack(h, { gap: "4", align: "baseline" }).children(
		RowLabel(h, label),
		Typography(h, { size: "sm", tone: "muted" }).children(note),
	)

const Segment = <M>(h: Html.H<M>, count: number, total: number, color: string) => {
	// A bucket without logs has no shares to draw.
	const share = total === 0 ? 0 : Num.divideUnsafe(count, total)
	return share >= 0.005
		? h.span.class("w-full shrink-0").attr(
				"style",
				styleText({
					height: `${Num.ReducerMin.combine(100, Num.multiply(share, 100))}%`,
					"background-color": color,
				}),
			)
		: null
}

const countOf = (entries: ReadonlyArray<readonly [string, number]>, severities: ReadonlyArray<string>) =>
	Arr.reduce(
		Arr.filter(entries, ([severity]) => severities.includes(Str.toUpperCase(severity))),
		0,
		(sum, [, count]) => Num.sum(sum, count),
	)

const LogsRow = <M>(h: Html.H<M>, points: ReadonlyArray<LogBucket>, href: string) => {
	if (points.length === 0) return RowNote(h, "Logs", "No logs in this window")
	const bars = Arr.map(points, (point) => {
		const entries = Rec.toEntries(point.series)
		return {
			bucket: point.bucket,
			total: Arr.reduce(entries, 0, (sum, [, count]) => Num.sum(sum, count)),
			errors: countOf(entries, ["ERROR", "FATAL"]),
			warnings: countOf(entries, ["WARN", "WARNING"]),
		}
	})
	const totals = Arr.reduce(bars, { lines: 0, errors: 0, warnings: 0 }, (sum, bar) => ({
		lines: Num.sum(sum.lines, bar.total),
		errors: Num.sum(sum.errors, bar.errors),
		warnings: Num.sum(sum.warnings, bar.warnings),
	}))
	const peak = Num.ReducerMax.combineAll([...Arr.map(bars, (bar) => bar.total), 1])
	return VStack(h, { gap: "2.5" }).children(
		HStack(h, { align: "baseline", wrap: true, className: "gap-x-4 gap-y-1" }).children(
			RowLabel(h, "Logs"),
			Figure(h, formatNumber(totals.lines), "lines"),
			Figure(
				h,
				formatNumber(totals.errors),
				"errors",
				totals.errors > 0 ? "text-severity-error" : undefined,
			),
			Figure(
				h,
				formatNumber(totals.warnings),
				"warnings",
				totals.warnings > 0 ? "text-severity-warn" : undefined,
			),
			h.span.class("flex-1"),
			TextLink(h, { href, size: "xs", weight: "normal", className: "shrink-0" }).children(
				"View logs →",
			),
		),
		HStack(h, { align: "end", className: "h-10 gap-px" })
			.attr("aria-hidden", "true")
			.children(
				Arr.map(bars, (bar) =>
					VStack(h, {
						as: "span",
						justify: "end",
						shrink: true,
						grow: true,
						className: "overflow-hidden rounded-2xs",
					})
						.key(bar.bucket)
						.attrs({
							title: `${formatNumber(bar.total)} lines${bar.errors > 0 ? ` · ${formatNumber(bar.errors)} errors` : ""}`,
							style: styleText({
								height: `${bar.total === 0 ? 0 : Num.ReducerMax.combine(6, Num.multiply(Num.divideUnsafe(bar.total, peak), 100))}%`,
							}),
						})
						.children(
							Segment(h, bar.errors, bar.total, SEVERITY_COLORS.ERROR ?? ""),
							Segment(h, bar.warnings, bar.total, SEVERITY_COLORS.WARN ?? ""),
							h.span
								.class("flex-1")
								.attr("style", styleText({ "background-color": SEVERITY_COLORS.INFO ?? "" })),
						),
				),
			),
	)
}

const TracesFigures = <M>(h: Html.H<M>, row: OverviewRow | null, href: string) =>
	row === null
		? RowNote(h, "Traces", "No spans in this window")
		: HStack(h, { align: "baseline", wrap: true, className: "gap-x-4 gap-y-1 border-t pt-3.5" }).children(
				RowLabel(h, "Traces"),
				Figure(h, formatNumber(row.spanCount), "spans"),
				Figure(h, formatLatency(row.p95LatencyMs), "p95"),
				Figure(
					h,
					formatErrorRate(row.errorRate),
					"error rate",
					row.errorRate > 0 ? "text-severity-error" : undefined,
				),
				h.span.class("flex-1"),
				TextLink(h, {
					href,
					size: "xs",
					weight: "normal",
					className: "shrink-0",
				}).children("View traces →"),
			)

export type SignalReads = Readonly<{
	logs: Read<ReadonlyArray<LogBucket>>
	traces: Read<ReadonlyArray<OverviewRow>>
}>

/** What the one service did over the incident window, logs then traces. */
export const SignalsCard = <M>(h: Html.H<M>, investigation: V2Investigation, reads: SignalReads) => {
	const window = signalWindowOf(investigation)
	const service = signalServiceOf(investigation)
	if (window === null || service === null) return null
	const range = { startTime: window.startTime, endTime: window.endTime }
	const search = { services: [service], ...range }
	const logs = matchRead(reads.logs, {
		onEmpty: () => RowSkeleton(h, "Logs", "h-10"),
		onFailure: () => RowNote(h, "Logs", "Couldn't load logs"),
		onData: (points) => LogsRow(h, points, hrefOf(AppRoute.Logs({ search }))),
	})
	const traces = matchRead(reads.traces, {
		onEmpty: () => RowSkeleton(h, "Traces", "h-5"),
		onFailure: () => RowNote(h, "Traces", "Couldn't load traces"),
		onData: (rows) => TracesFigures(h, busiestRowOf(rows, service), hrefOf(AppRoute.Traces({ search }))),
	})
	return Panel(h, { className: "shrink-0 gap-4 px-5 py-4" }).children(
		HStack(h, { gap: "2", as: "header" }).children(
			ServiceLabel(h, { serviceName: service, size: "sm", tone: "foreground" }),
			window.label
				? Typography(h, {
						size: "xs",
						tone: "muted",
						truncate: true,
						className: "min-w-0 flex-1",
					}).children("· ", window.label)
				: h.span.class("flex-1"),
			TextLink(h, {
				href: hrefOf(AppRoute.Service({ serviceName: service, search: range })),
				size: "xs",
				weight: "normal",
				className: "shrink-0",
			}).children("Open service →"),
		),
		logs,
		traces,
	)
}
