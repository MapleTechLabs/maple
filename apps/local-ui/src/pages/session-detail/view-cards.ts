/** The Local session page's Client, Correlated traces and Event transcript cards. */
import { TextLink } from "@maple/views/kit/TextLink"
import { LaneLink } from "@maple/views/kit/LaneLink"
import type { Html } from "effect/ui/html"
import { countLabel, EMPTY_VALUE, formatDuration } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { hostFromUrl } from "@maple/ui/lib/replay"
import { cn } from "@maple/ui/lib/utils"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { RevealIcon } from "@maple/views/kit/RevealIcon"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { parseClickHouseDateTime, type WarehouseTime } from "../../lib/time"
import { hrefFor } from "../../route"
import { LocalSessionDetailMessage, type SessionDetail, type SessionTrace, type TranscriptEvent } from "./def"
import { Card } from "./view-hero"

type H = Html.H<LocalSessionDetailMessage>

const Text = (h: H, value: string, shown: string) => TruncatedText(h, { text: value }, [shown])

export const ClientCard = (h: H, session: SessionDetail, label: string) =>
	Card(
		h,
		"Client",
		KeyValueList(h, {
			layout: "stacked",
			className: "grid-cols-2 gap-x-4 gap-y-3 text-sm [&_dt]:text-xs",
		}).children(
			KeyValue(h, { label: "User" }, [Text(h, label, label || "-")]),
			KeyValue(h, { label: "Browser" }, [Text(h, session.browserName, session.browserName || "-")]),
			KeyValue(h, { label: "OS" }, [Text(h, session.osName, session.osName || "-")]),
			KeyValue(h, { label: "Device" }, [Text(h, session.deviceType, session.deviceType || "-")]),
			KeyValue(h, { label: "Service" }, [
				session.serviceName
					? TextLink(h, {
							href: hrefFor(`/services/${encodeURIComponent(session.serviceName)}`),
							tone: "inherit",
							className: "flex gap-1.5 min-w-0",
						}).children(ServiceLabel(h, { serviceName: session.serviceName, dot: "sm" }))
					: EMPTY_VALUE,
			]),
			KeyValue(h, { label: "Entry URL", className: "col-span-2" }, [
				Text(h, session.urlInitial, hostFromUrl(session.urlInitial) || "-"),
			]),
			KeyValue(h, { label: "User agent", className: "col-span-2" }, [
				Text(h, session.userAgent, session.userAgent || "-"),
			]),
		),
	)

const TraceItem = (h: H, trace: SessionTrace) =>
	h.li.key(trace.traceId).children(
		LaneLink(h, {
			href: hrefFor(`/traces/${encodeURIComponent(trace.traceId)}`),
			isSelected: false,
			className: hstackClass({
				gap: "2",
				className:
					"group w-full rounded-md border px-2.5 py-2 text-left hover:border-primary-a4 active:border-primary-a4 hover:bg-surface-sunken active:bg-surface-sunken",
			}),
		}).children(
			StatusDot(h, { tone: trace.hasError !== 0 ? "crit" : "neutral" }),
			h.span.class("min-w-0 flex-1").children(
				Typography(h, { size: "sm", truncate: true, className: "block" }).children(
					trace.rootSpanName || shortId(trace.traceId, "trace", { length: 12 }),
				),
				HStack(h, {
					as: "span",
					gap: "1.5",
					shrink: true,
					className: typographyClass({ size: "xs", tone: "muted" }),
				}).children(
					trace.rootServiceName
						? ServiceLabel(h, { serviceName: trace.rootServiceName, dot: "sm" }, [
								Typography(h, { className: "shrink-0 whitespace-nowrap" }).children(
									"· ",
									countLabel(trace.spanCount, "span"),
								),
							])
						: Typography(h, { truncate: true }).children(
								"unknown · ",
								countLabel(trace.spanCount, "span"),
							),
				),
			),
			Typography(h, { size: "xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
				formatDuration(trace.durationMs),
			),
			RevealIcon(h, "ArrowRightIcon"),
		),
	)

const TraceList = (h: H, traces: ReadonlyArray<SessionTrace>, linked: number) =>
	h.ul.class("space-y-1.5").children(
		Arr.map(traces, (trace) => TraceItem(h, trace)),
		missingTraces(h, Num.subtract(linked, traces.length)),
	)

/** The linked traces the list leaves out: their spans are not stored here (yet), or the list is full. */
const missingTraces = (h: H, count: number) =>
	count > 0 &&
	h.li.children(
		Typography(h, { size: "xs", tone: "muted" }).children(
			`${countLabel(count, "more linked trace")} not shown.`,
		),
	)

export const TracesCard = (
	h: H,
	traces: AsyncResult.AsyncResult<ReadonlyArray<SessionTrace>, LoadFailure>,
	traceIds: ReadonlyArray<string>,
) =>
	Card(
		h,
		`Correlated traces · ${traceIds.length}`,
		traceIds.length === 0
			? Typography(h, { as: "p", size: "sm", tone: "muted" }).children("No backend traces correlated")
			: AsyncResult.isInitial(traces) || (traces.waiting && Option.isNone(AsyncResult.value(traces)))
				? Spinner(h, "size-4")
				: AsyncResult.isFailure(traces) && Option.isNone(AsyncResult.value(traces))
					? ErrorState(h, {
							failure: Option.getOrElse(AsyncResult.error(traces), () =>
								toLoadFailure(traces.cause),
							),
							title: "Couldn't load correlated traces",
							variant: "inline",
							onRetry: LocalSessionDetailMessage.ClickedRetryDetail(),
						})
					: TraceList(
							h,
							Option.getOrElse(AsyncResult.value(traces), () => []),
							traceIds.length,
						),
	)

const offsetLabel = (startTime: WarehouseTime, ts: WarehouseTime): string => {
	const start = parseClickHouseDateTime(startTime)
	const at = parseClickHouseDateTime(ts)
	if (start === null || at === null) return ""
	const deltaMs = Num.ReducerMax.combine(0, Num.subtract(at, start))
	if (deltaMs < 1000) return `+${deltaMs}ms`
	return `+${Num.divideUnsafe(deltaMs, 1000).toFixed(1)}s`
}

const EVENT_ICONS: ReadonlyMap<string, IconName> = new Map([
	["navigation", "GlobeIcon"],
	["click", "PulseIcon"],
	["input", "PulseIcon"],
	["console", "CodeIcon"],
	["network", "NetworkNodesIcon"],
	["error", "CircleWarningIcon"],
] as const)

const isErrorEvent = (event: TranscriptEvent): boolean =>
	event.type === "error" ||
	(event.type === "console" && event.level === "error") ||
	(event.type === "network" && event.netStatus >= 400)

const MUTED = "truncate text-xs text-muted-foreground"

/** A transcript line in the classes the Foldkit transcript gave each event kind. */
const Line = (h: H, className: string) => h.p.class(className)

const EventBody = (h: H, event: TranscriptEvent) => {
	if (event.type === "navigation") return Line(h, MUTED).children(event.url || "-")
	if (event.type === "click")
		return Line(h, MUTED).children(event.targetText || event.targetSelector || "element")
	if (event.type === "input")
		return Line(h, "truncate font-mono text-xs text-muted-foreground").children(
			event.targetSelector || "input",
		)
	if (event.type === "console")
		return Line(h, "break-words text-xs text-muted-foreground").children(event.message)
	if (event.type === "network")
		return Line(h, MUTED).children(
			Typography(h, { tone: "foreground", weight: "medium" }).children(event.netMethod),
			" ",
			event.netUrl,
			h.span
				.class(cn("ml-1.5 tabular-nums", event.netStatus >= 400 && "text-severity-error"))
				.children(
					event.netStatus !== 0 ? String(event.netStatus) : "-",
					" · ",
					String(Num.round(event.netDurationMs, 0)),
					"ms",
				),
		)
	if (event.type === "error")
		return h.div.children(
			Line(h, "break-words text-xs text-severity-error").children(event.message),
			event.errorStack
				? h.pre
						.class(
							"mt-1 max-h-24 overflow-auto whitespace-pre-wrap rounded-sm bg-surface-sunken p-1.5 font-mono text-3xs text-muted-foreground",
						)
						.children(event.errorStack)
				: null,
		)
	return Line(h, MUTED).children(event.message)
}

export const Transcript = (h: H, events: ReadonlyArray<TranscriptEvent>, startTime: WarehouseTime) =>
	h.ol.class("space-y-3").children(
		Arr.map(events, (event) =>
			HStack(h, { as: "li", gap: "3", align: "stretch" })
				.key(`${event.seq}-${String(event.timestamp)}`)
				.children(
					h.span
						.class(
							cn(
								"mt-0.5 grid size-6 shrink-0 place-items-center rounded-full",
								isErrorEvent(event)
									? "bg-severity-error-a2 text-severity-error"
									: "bg-muted text-muted-foreground",
							),
						)
						.children(
							Icon(h, EVENT_ICONS.get(event.type) ?? "CodeIcon", { className: "size-3.5" }),
						),
					h.div.class("min-w-0 flex-1").children(
						HStack(h, { gap: "2", align: "baseline", justify: "between" }).children(
							Typography(h, {
								size: "xs",
								weight: "medium",
								className: "capitalize",
							}).children(event.type),
							Typography(h, {
								size: "2xs",
								tone: "muted",
								numeric: true,
								className: "shrink-0",
							}).children(offsetLabel(startTime, event.timestamp)),
						),
						EventBody(h, event),
					),
				),
		),
	)
