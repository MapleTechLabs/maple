// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One Query Insights statement, its callers and its slowest traced calls (Effect UI), as the Foldkit `gcp/workload/view-sql-peek`. */
import { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatLatency, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { LATENCY_BAR_TONE, latencyLevel, latencyToneClass } from "@maple/ui/lib/latency-tone"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { formatClockInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton, SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { gcpAppWait } from "../../../../page/infra-integrations/gcp/cloud-sql-signals"
import type { StatementSpan } from "../../../../page/infra-integrations/gcp/data"
import { type QueryPeek, statementTracesHref } from "./peek"
import { AppRoute, hrefOf } from "../../../../route"
import { HeroChip } from "../../../kit/InfraDetailParts"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import type { TimeSearch } from "./Charts"
import { WorkloadMessage as Msg } from "./def"
import { appP95Tone, lockTone } from "./Sql"

type H = Html.H<Msg>

/** The peek sheet's id. */
export const PEEK_ID = "gcp-query-peek"

/** A peek list row: a link on the subtle hairline that tints on hover. */
const PEEK_ROW =
	"flex items-center gap-3 border-b border-border-subtle px-1 py-2 last:border-0 hover:bg-surface-sunken active:bg-surface-sunken"

const DB_TRACING_DOCS = "https://maple.dev/docs/concepts/otel-conventions#database-queries"
const SPAN_ROWS = 5
const SUB = typographyClass({ size: "2xs", tone: "muted" })

type Read<A> = Readonly<{ value: A | null; isWaiting: boolean; failure: LoadFailure | null }>

export type QueryPeekInputs = Readonly<{
	peek: QueryPeek | null
	/** `instance / database`, the eyebrow's subject. */
	where: string
	spans: Read<ReadonlyArray<StatementSpan>>
	/** The traces' side of the instance: until it is in, "not traced" would be a guess. */
	traceSide: Read<unknown>
	timeSearch: TimeSearch
	timeZone: string
	nowMs: number
}>

const SectionHead = (h: H, title: string, hint: string) =>
	HStack(h, { gap: "3", align: "baseline", justify: "between" }).children(
		Heading(h, { level: 3, variant: "section", className: "shrink-0" }).children(title),
		h.span.class(cn(SUB, "truncate")).children(hint),
	)

const Header = (h: H, peek: QueryPeek, inputs: QueryPeekInputs) => {
	const where = inputs.where
	const traced = peek.traced
	return DialogHeader(h, "sheet", "gap-2 pr-14").children(
		Eyebrow(h, { as: "div", className: hstackClass({ gap: "2" }) }, ["Statement", h.span(`· ${where}`)]),
		DialogTitle(h, "sheet", PEEK_ID, "sr-only").children(`Statement on ${where}`),
		DialogDescription(h, "sheet", PEEK_ID, "sr-only").children(
			"Query Insights figures for the statement and the traced calls that ran it",
		),
		h.div.class("relative rounded-md border bg-surface-well").children(
			h.pre
				.class(
					"max-h-48 overflow-auto px-3 py-2.5 pr-10 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground",
				)
				.children(peek.statement.querystring),
			h.div.class("absolute top-1.5 right-1.5").children(
				CopyButton(h, {
					key: `copy-${peek.statement.queryHash}`,
					props: { value: peek.statement.querystring, label: "statement" },
				}),
			),
		),
		HStack(h, { gap: "1.5", wrap: true }).children(
			HeroChip(h, `hash ${peek.statement.queryHash}`),
			HeroChip(
				h,
				traced !== undefined
					? `Query Insights + ${traced.serviceCount} ${traced.serviceCount === 1 ? "service" : "services"} traced`
					: inputs.traceSide.value !== null
						? "Query Insights only"
						: "Query Insights",
			),
		),
	)
}

const Stats = (h: H, peek: QueryPeek): ReadonlyArray<View.Content<Msg>> => {
	const { statement, traced } = peek
	const db = statement.p95LatencyMillis
	const app = traced?.appP95Ms
	const rowsPerCall = statement.calls > 0 ? statement.rows / statement.calls : undefined
	const wait = gcpAppWait(
		[statement],
		traced === undefined ? new Map() : new Map([[statement.queryHash, traced]]),
	)
	const item = (eyebrow: string, value: string, className?: string) =>
		StatRailItem(h, {
			eyebrow,
			value,
			compact: true,
			className: "px-4 py-3",
			valueClassName: cn("text-xl", className),
		})
	return [
		StatRail(h).children(
			item("Calls", formatNumber(statement.calls)),
			item(
				"DB p95",
				db === null ? EMPTY_VALUE : formatLatency(db),
				db === null ? undefined : latencyToneClass(db),
			),
			item("App p95", app === undefined ? EMPTY_VALUE : formatLatency(app), appP95Tone(db, app)),
			item("Lock wait", formatPercent(statement.lockShare), lockTone(statement.lockShare)),
		),
		h.div
			.class(cn(SUB, "flex flex-wrap gap-x-4 gap-y-1 font-mono"))
			.children(
				rowsPerCall === undefined
					? null
					: h.span(
							`${formatNumber(Math.round(rowsPerCall))} ${Math.round(rowsPerCall) === 1 ? "row" : "rows"} per call`,
						),
				h.span(`I/O wait ${formatPercent(statement.ioShare)}`),
				statement.p50LatencyMillis === null
					? null
					: h.span(`DB p50 ${formatLatency(statement.p50LatencyMillis)}`),
				h.span(`${formatPercent(statement.executionShare)} of instance DB time`),
			),
		...(wait === null
			? []
			: [
					h.div
						.class("space-y-1 rounded-md border border-severity-error-a4 p-3")
						.children(
							Typography(h, {
								size: "xs",
								tone: "foreground",
								weight: "medium",
								as: "p",
							}).children(
								`${wait.service} waits ${formatLatency(wait.appP95Ms)} for a query the database runs in ${formatLatency(wait.dbP95Ms)}`,
							),
							h.p
								.class(SUB)
								.children(
									"The time is spent outside the database: the network, or waiting on the connection pool.",
								),
						),
				]),
	]
}

const Callers = (h: H, peek: QueryPeek, timeSearch: TimeSearch) => {
	const traced = peek.traced
	const services = traced?.services ?? []
	const more = (traced?.serviceCount ?? 0) - services.length
	return h.section.class("space-y-2").children(
		SectionHead(h, "Called by", more > 0 ? `the busiest, +${more} more` : "client spans"),
		h.div.class("border-y border-border-subtle").children(
			...Arr.map(services, (service) =>
				SelectableRow(h, {
					href: hrefOf(AppRoute.Service({ serviceName: service, search: timeSearch })),
					isSelected: false,
					className: PEEK_ROW,
				})
					.key(service)
					.children(
						ServiceLabel(h, {
							serviceName: service,
							size: "xs",
							tone: "foreground",
							className: "flex-1",
						}),
						Typography(h, { tone: "muted" }).children(Icon(h, "ChevronRightIcon", { size: 14 })),
					),
			),
		),
	)
}

const SpanRow = (
	h: H,
	span: StatementSpan,
	slowestMs: number,
	clock: Readonly<{ timeZone: string; nowMs: number }>,
) =>
	SelectableRow(h, {
		href: hrefOf(
			AppRoute.Trace({ traceId: span.traceId, search: { spanId: span.spanId, t: span.timestamp } }),
		),
		isSelected: false,
		className: PEEK_ROW,
	})
		.key(span.spanId)
		.attr("aria-label", `Open trace: ${span.serviceName}, ${formatLatency(span.durationMs)}`)
		.children(
			Timestamp(h, {
				value: span.timestamp,
				timeZone: clock.timeZone,
				nowMs: clock.nowMs,
				label: formatClockInTimezone(span.timestamp, { timeZone: clock.timeZone }),
				mono: true,
				className: typographyClass({ size: "2xs", tone: "muted", className: "w-16 shrink-0" }),
			}),
			ServiceLabel(h, {
				serviceName: span.serviceName,
				size: "xs",
				tone: "foreground",
				className: "w-28 shrink-0",
			}),
			Meter(h, {
				value: span.durationMs,
				max: slowestMs,
				minVisible: 4,
				fillClassName: LATENCY_BAR_TONE[latencyLevel(span.durationMs)],
				className: "min-w-0 flex-1",
			}),
			h.span
				.class(cn("w-14 shrink-0 text-right text-xs tabular-nums", latencyToneClass(span.durationMs)))
				.children(formatLatency(span.durationMs)),
			Typography(h, { tone: "muted" }).children(Icon(h, "ArrowRightIcon", { size: 14 })),
		)

const SlowestCalls = (h: H, inputs: QueryPeekInputs) => {
	const spans = inputs.spans.value
	const body =
		spans !== null
			? spans.length === 0
				? EmptyMessage(h, { dashed: true, size: "xs", className: "px-3 py-4" }).children(
						"No traced call of it was kept in this window",
					)
				: h.div
						.class(cn("border-y border-border-subtle", refreshingClass(inputs.spans.isWaiting)))
						.children(
							...Arr.map(spans, (span) => SpanRow(h, span, spans[0]?.durationMs ?? 0, inputs)),
						)
			: inputs.spans.failure !== null
				? ErrorState(h, {
						failure: inputs.spans.failure,
						title: "Couldn't load the calls",
						variant: "inline",
						onRetry: Msg.ClickedRetryStatementSpans(),
					})
				: h.div
						.attrs({ class: "space-y-2 py-2", "aria-busy": "true" })
						.children(
							...Arr.makeBy(SPAN_ROWS, () =>
								Skeleton(h, { className: "h-5 w-full rounded-sm" }),
							),
						)
	return h.section
		.class("space-y-2")
		.children(SectionHead(h, "Slowest calls", "open one to see its whole trace"), body)
}

const NotTraced = (h: H) =>
	VStack(h, { gap: "3", align: "start", className: "rounded-md border border-dashed px-5 py-6" }).children(
		HStack(h, {
			align: "center",
			justify: "center",
			as: "span",
			className: "size-8 rounded-md bg-muted text-muted-foreground",
		}).children(Icon(h, "DatabaseIcon", { size: 16 })),
		Heading(h, { level: 3, variant: "section" }).children("No traces recorded this query"),
		h.p
			.class("max-w-md text-xs leading-relaxed text-muted-foreground")
			.children(
				"No client span with this statement reached Maple in this window, so there is no caller or trace to open. Trace the service that runs it with OpenTelemetry's database instrumentation, keeping ",
				h.code.class("font-mono").children("db.query.text"),
				" on the span.",
			),
		LinkButton(h, { variant: "outline", size: "sm", href: DB_TRACING_DOCS }, [
			"Set up database tracing",
			Icon(h, "ArrowRightIcon"),
		]).attrs({ target: "_blank", rel: "noreferrer" }),
	)

/** A statement the traces did not match: still loading, failed, or not traced at all. */
const Untraced = (h: H, inputs: QueryPeekInputs) =>
	inputs.traceSide.value !== null
		? NotTraced(h)
		: inputs.traceSide.failure !== null
			? ErrorState(h, {
					failure: inputs.traceSide.failure,
					title: "Couldn't load what the traces saw",
					variant: "inline",
				})
			: SkeletonBlock(h, { height: "40" })

const Footer = (h: H, peek: QueryPeek, timeSearch: TimeSearch) =>
	DialogFooter(
		h,
		"sheet",
		"flex-row items-center justify-between gap-3 border-t py-3 sm:justify-between",
	).children(
		Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
			`${peek.index + 1} of ${peek.count} statements`,
		),
		peek.traced === undefined
			? null
			: LinkButton(h, { size: "sm", href: statementTracesHref(peek, timeSearch) }, [
					"View in Traces",
					Icon(h, "ArrowRightIcon"),
				]),
	)

/** The sheet, open while `search.peek` names a statement of the table; its content renders only then. */
export const QueryPeekSheet = (h: H, inputs: QueryPeekInputs) => {
	const peek = inputs.peek
	return Dialog(h, {
		key: `${PEEK_ID}-sheet`,
		props: { id: PEEK_ID, kind: "sheet", open: peek !== null, hasTrigger: false },
		onEmit: { RequestedClose: () => Msg.ClosedQueryPeek(), RequestedOpen: () => undefined },
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "p-0", size: "detail", side: "right" })?.children(
				...(peek === null
					? []
					: [
							Header(h, peek, inputs),
							DialogPanel(h, "sheet", PEEK_ID, { className: "space-y-5" }).children(
								...Stats(h, peek),
								...(peek.traced === undefined
									? [Untraced(h, inputs)]
									: [Callers(h, peek, inputs.timeSearch), SlowestCalls(h, inputs)]),
							),
							Footer(h, peek, inputs.timeSearch),
						]),
			) ?? View.text(""),
	})
}
