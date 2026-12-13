// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One error type's card on the Local errors page: the header toggles a panel of its most recently
 * errored traces, read while the card is open. The card owns its open state and that read.
 */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { formatDuration, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { DividedList } from "@maple/views/kit/Rule"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, type DateTime, Option, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { parseClickHouseDateTime } from "../../lib/time"
import { hrefFor } from "../../route"
import { ErrorsArgs, type ErrorTrace, ErrorTypeRow, ReadErrorTraces, RefreshErrors } from "./def"

export const ErrorTypeCardProps = Schema.Struct({
	row: ErrorTypeRow,
	/** The page's hash params, carried into each trace link. */
	search: Schema.String,
	/** What the page's reads take; `null` until its window is read. */
	args: Schema.NullOr(Schema.Struct(ErrorsArgs)),
	nowMs: Schema.Number,
	timeZone: Schema.String,
})
export type ErrorTypeCardProps = typeof ErrorTypeCardProps.Type

const Msg = UiSchema.TaggedEnum({ ClickedHeader: {}, ClickedRetryTraces: {} })
type Msg = typeof Msg.Type
type H = Html.H<Msg>

const ErrorTypeCardDef = Html.component({
	name: "LocalErrorTypeCard",
	props: ErrorTypeCardProps,
	model: Schema.Struct({ isExpanded: Schema.Boolean }),
	message: Msg,
	queries: {
		traces: {
			query: ReadErrorTraces,
			args: ({ props, model }) =>
				model.isExpanded && props.args !== null
					? { fingerprintHash: props.row.fingerprintHash, ...props.args }
					: undefined,
		},
	},
})

type Clock = Readonly<{ nowMs: number; timeZone: string }>

const RelativeTime = (h: H, value: DateTime.Utc, clock: Clock) => {
	const ms = parseClickHouseDateTime(value)
	return ms === null
		? "-"
		: Timestamp(h, {
				value: ms,
				format: "relative",
				nowMs: clock.nowMs,
				timeZone: clock.timeZone,
				className: "cursor-pointer",
			})
}

const Services = (h: H, row: ErrorTypeRow) =>
	row.serviceNames.length > 0
		? [
				...Arr.map(row.serviceNames, (serviceName) =>
					Badge(h, { variant: "outline", size: "xs" }).children(
						ServiceLabel(h, { serviceName, truncate: "none" }),
					),
				),
				row.affectedServicesCount > row.serviceNames.length
					? Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children(
							"+",
							String(Num.subtract(row.affectedServicesCount, row.serviceNames.length)),
							" more",
						)
					: null,
			]
		: [
				Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children(
					row.affectedServicesCount === 1 ? "1 service" : `${row.affectedServicesCount} services`,
				),
			]

const Header = (h: H, row: ErrorTypeRow, isExpanded: boolean, panelId: string, clock: Clock) =>
	Pressable(h, {
		className: hstackClass({
			gap: "3",
			className: "w-full px-4 py-3 text-left hover:bg-surface-sunken active:bg-surface-sunken",
		}),
	})
		.attrs({ "aria-expanded": isExpanded ? "true" : "false", "aria-controls": panelId })
		.on("click", Msg.ClickedHeader())
		.children(
			Icon(h, "CircleWarningIcon", { className: "size-4 shrink-0 text-severity-error" }),
			h.span.class("min-w-0 flex-1").children(
				HStack(h, {
					align: "baseline",
					wrap: true,
					as: "span",
					className: "gap-x-2 gap-y-1",
				}).children(
					Typography(h, { size: "sm", weight: "medium", truncate: true }).children(
						row.errorLabel || "Unknown Error",
					),
					...Services(h, row),
				),
				row.sampleMessage
					? Typography(h, {
							size: "xs",
							tone: "muted",
							mono: true,
							truncate: true,
							className: "block",
						}).children(row.sampleMessage)
					: null,
			),
			h.span.class("shrink-0 text-right").children(
				Typography(h, {
					size: "sm",
					tone: "error",
					weight: "semibold",
					numeric: true,
					className: "block",
				}).children(formatNumber(row.count)),
				Typography(h, { size: "3xs", tone: "muted", className: "block" }).children(
					"last seen ",
					RelativeTime(h, row.lastSeen, clock),
				),
			),
			Icon(h, "ChevronDownIcon", {
				className: cn(
					"size-4 shrink-0 text-muted-foreground transition-transform",
					isExpanded && "rotate-180",
				),
			}),
		)

/** The view's params, plus the error span to focus when the trace has one. */
const traceLinkHref = (trace: ErrorTrace, search: string): string => {
	const params = new URLSearchParams(Rec.fromEntries(new URLSearchParams(search)))
	if (trace.errorSpanId) params.set("spanId", trace.errorSpanId)
	return hrefFor(`/traces/${encodeURIComponent(trace.traceId)}`, params)
}

const TraceItem = (h: H, trace: ErrorTrace, search: string, clock: Clock) =>
	h.li.key(trace.traceId).children(
		h.a
			.attrs({
				href: traceLinkHref(trace, search),
				class: hstackClass({
					gap: "3",
					className:
						"w-full py-2 text-left text-xs text-muted-foreground hover:text-foreground active:text-foreground",
				}),
			})
			.children(
				Typography(h, { mono: true, truncate: true, className: "min-w-0 flex-1" }).children(
					trace.errorSpanName || trace.rootSpanName || trace.traceId,
					trace.errorServiceName
						? h.span.class("ml-2 text-foreground-subtle").children(trace.errorServiceName)
						: null,
				),
				Typography(h, { numeric: true, className: "shrink-0" }).children(
					String(trace.spanCount),
					" spans",
				),
				Typography(h, { numeric: true, className: "shrink-0" }).children(
					formatDuration(Num.divideUnsafe(trace.durationMicros, 1000)),
				),
				Typography(h, { numeric: true, className: "shrink-0" }).children(
					RelativeTime(h, trace.startTime, clock),
				),
			),
	)

type Traces = Parameters<Parameters<typeof ErrorTypeCardDef.view>[0]>[0]["queries"]["traces"]

const Panel = (h: H, traces: Traces, search: string, clock: Clock) => {
	if (AsyncResult.isInitial(traces) || (traces.waiting && Option.isNone(AsyncResult.value(traces))))
		return HStack(h, { justify: "center", className: "h-16" }).children(Spinner(h, "size-4"))
	if (AsyncResult.isFailure(traces) && Option.isNone(AsyncResult.value(traces)))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(traces), () => toLoadFailure(traces.cause)),
			title: "Couldn't load traces",
			onRetry: Msg.ClickedRetryTraces(),
		})
	const rows = Option.getOrElse(AsyncResult.value(traces), () => [])
	if (rows.length === 0)
		return Typography(h, { as: "p", size: "xs", tone: "muted", className: "py-2" }).children(
			"No traces for this error in this window",
		)
	return DividedList(h, { as: "ul", bordered: false }).children(
		Arr.map(rows, (trace) => TraceItem(h, trace, search, clock)),
	)
}

const CardView = (h: H, isExpanded: boolean, props: ErrorTypeCardProps, traces: Traces) => {
	const clock = { nowMs: props.nowMs, timeZone: props.timeZone }
	const panelId = `error-traces-${props.row.fingerprintHash}`
	return h.div
		.class("rounded-md border bg-card")
		.children(
			Header(h, props.row, isExpanded, panelId, clock),
			isExpanded
				? h.div
						.attrs({ id: panelId, class: "border-t px-4 py-2" })
						.children(Panel(h, traces, props.search, clock))
				: null,
		)
}

export const ErrorTypeCard = ErrorTypeCardDef.make({
	init: () => ({ isExpanded: false }),
	update: {
		ClickedHeader: ($) => $.evolve({ isExpanded: !$.model.isExpanded }),
		// Refetches every errors read, this card's traces among them.
		ClickedRetryTraces: ($) => $.run(RefreshErrors.make({})),
	},
	view: (h, model) => CardView(h, model.isExpanded, h.props, h.queries.traces),
})

/** The card drawn open, for parity. */
export const OpenErrorTypeCard = ErrorTypeCardDef.make({
	init: () => ({ isExpanded: true }),
	update: ($) => $.model,
	view: (h, model) => CardView(h, model.isExpanded, h.props, h.queries.traces),
})
