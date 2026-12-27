import { ROW_LINK_ATTRIBUTE } from "@maple/views/kit/TooltipTrigger"
import { BadgeLink } from "@maple/views/kit/Display"
import {
	ERROR_INCIDENT_AUTO_RESOLVE_MINUTES,
	type ErrorIncidentDocument,
	type ErrorIssueSampleTrace,
} from "@maple/domain/http"
import { EMPTY_VALUE, formatDuration, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { AppRoute, hrefOf } from "../../route"
import { clickableRowClass } from "@maple/views/kit/table.helpers"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { docsUrl } from "../../kit/docs"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../kit/RelativeTime"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"

type Clock = Readonly<{ nowMs: number; timeZone: string }>

const REASON_LABEL = {
	first_seen: "First seen",
	regression: "Regression",
	reopened: "Reopened",
	manual: "Manual",
} satisfies Record<ErrorIncidentDocument["reason"], string>

// Nothing asks you to close an incident, so `resolved` is spelled out.
const STATUS_EXPLANATION = {
	open: "Open until the error goes quiet, or you mark the issue Done.",
	resolved: `Incidents resolve on their own when the error goes quiet: no new occurrences for ${ERROR_INCIDENT_AUTO_RESOLVE_MINUTES} minutes after the last one. Marking the issue Done resolves its open incidents too.`,
} satisfies Record<ErrorIncidentDocument["status"], string>

const incidentRow = <M>(h: Html.H<M>, incident: ErrorIncidentDocument, clock: Clock) => {
	const isOpen = incident.status === "open"
	return TableRow(h).children(
		TableCell(h, "w-8 p-0").children(
			h.span
				.class(cn("block h-full w-[3px]", isOpen ? "bg-severity-error" : "bg-border-subtle"))
				.attr("aria-hidden", "true"),
		),
		TableCell(h).children(
			HStack(h, { gap: "2", align: "center", inline: true, as: "span", className: "cursor-default" })
				.attrs({ "data-base-ui-tooltip-trigger": "", tabindex: "0" })
				.attrs(tooltipTrigger(STATUS_EXPLANATION[incident.status]))
				.children(
					StatusDot(h, { tone: isOpen ? "crit" : "neutral" }),
					Eyebrow(h, { variant: "label", ...(isOpen && { tone: "error" as const }) }, [
						Str.capitalize(incident.status),
					]),
				),
		),
		TableCell(h, "text-muted-foreground").children(REASON_LABEL[incident.reason]),
		TableCell(h, typographyClass({ tone: "muted", numeric: true })).children(
			RelativeTime(h, { value: incident.firstTriggeredAt, ...clock }),
		),
		TableCell(h, "tabular-nums").children(RelativeTime(h, { value: incident.lastTriggeredAt, ...clock })),
		TableCell(h, typographyClass({ numeric: true, className: "text-right" })).children(
			formatNumber(incident.occurrenceCount),
		),
	)
}

export const IncidentsTable = <M>(
	h: Html.H<M>,
	incidents: ReadonlyArray<ErrorIncidentDocument>,
	clock: Clock,
) =>
	incidents.length === 0
		? Empty(h).children(
				EmptyHeader(h).children(
					EmptyTitle(h).children("No incidents yet"),
					EmptyDescription(h).children(
						"Incidents open on first-seen, regression, or reopened flare-ups.",
					),
				),
				DocsLink(h, docsUrl("errors")),
			)
		: Table(h).children(
				TableHeader(h).children(
					TableRow(h).children(
						TableHead(h, [], "w-8 p-0").attr("aria-label", "Status accent"),
						TableHead(h, ["Status"]),
						TableHead(h, ["Reason"]),
						TableHead(h, ["Opened"]),
						TableHead(h, ["Last triggered"]),
						TableHead(h, ["Events"], "text-right"),
					),
				),
				TableBody(h).children(Arr.map(incidents, (incident) => incidentRow(h, incident, clock))),
			)

/**
 * Which columns earn their place. A service, message or environment every sample shares says
 * nothing per row; a release or a user is worth a column as soon as any sample carries one.
 */
type OccurrenceColumns = Readonly<{
	service: boolean
	message: boolean
	environment: boolean
	release: boolean
	user: boolean
}>

const isVaried = (values: ReadonlyArray<string>): boolean => new Set(values).size > 1
const isAnySet = (values: ReadonlyArray<string>): boolean => Arr.some(values, (value) => value !== "")

export const occurrenceColumnsOf = (traces: ReadonlyArray<ErrorIssueSampleTrace>): OccurrenceColumns => ({
	service: isVaried(Arr.map(traces, (trace) => trace.serviceName)),
	message: isVaried(Arr.map(traces, (trace) => trace.exceptionMessage)),
	environment: isVaried(Arr.map(traces, (trace) => trace.deploymentEnv)),
	release: isAnySet(Arr.map(traces, (trace) => trace.serviceVersion)),
	user: isAnySet(Arr.map(traces, (trace) => trace.userId)),
})

export type OccurrenceTableOptions = Readonly<{
	columns: OccurrenceColumns
	/** A user's page, for the User column's links. */
	userHref: (userId: string) => string
}>

const emptyMark = <M>(h: Html.H<M>) => Typography(h, { tone: "faint" }).children(EMPTY_VALUE)

/** The value's view or, when the span carried none, the muted empty mark; built only when set. */
const valueOrEmpty = <M>(h: Html.H<M>, value: string, content: () => View.Content<M>) =>
	value === "" ? emptyMark(h) : content()

// The trace link is stretched over its row, so a click anywhere opens the trace; the user
// link sits above it, no wider than the id. A badge is positioned, which would hold the stretch to the badge itself.
const STRETCHED_LINK = "static after:absolute after:inset-0 after:content-['']"
const ABOVE_STRETCHED = "relative z-10"

const occurrenceRow = <M>(
	h: Html.H<M>,
	trace: ErrorIssueSampleTrace,
	index: number,
	clock: Clock,
	options: OccurrenceTableOptions,
) => {
	const { columns } = options
	// An occurrence not recorded on a span has no trace view to open and no duration to show.
	const span = Option.all({ traceId: trace.traceId, spanId: trace.spanId })
	return TableRow(h, cn("group/occurrence relative", Option.isSome(span) && clickableRowClass()))
		.key(
			Option.match(span, {
				onNone: () => `no-span:${index}`,
				onSome: ({ traceId, spanId }) => `${traceId}:${spanId}`,
			}),
		)
		.children(
			TableCell(
				h,
				typographyClass({ tone: "muted", numeric: true, className: "whitespace-nowrap" }),
			).children(RelativeTime(h, { value: trace.timestamp, ...clock })),
			columns.service
				? [
						TableCell(h).children(
							ServiceLabel(h, { serviceName: trace.serviceName, dot: "sm", truncate: "none" }),
						),
					]
				: [],
			columns.message
				? [
						TruncatedTableCell(h).children(
							TruncatedText(h, { text: trace.exceptionMessage }, [
								Arr.headNonEmpty(Str.split("\n")(trace.exceptionMessage)),
							]),
						),
					]
				: [],
			columns.environment
				? [
						TableCell(h).children(
							valueOrEmpty(h, trace.deploymentEnv, () =>
								Typography(h, {}).children(trace.deploymentEnv),
							),
						),
					]
				: [],
			columns.release
				? [
						TableCell(h, "whitespace-nowrap").children(
							valueOrEmpty(h, trace.serviceVersion, () =>
								Typography(h, { size: "xs", mono: true }).children(trace.serviceVersion),
							),
						),
					]
				: [],
			columns.user
				? [
						TruncatedTableCell(h).children(
							valueOrEmpty(h, trace.userId, () =>
								TextLink(h, {
									href: options.userHref(trace.userId),
									isMono: true,
									className: cn(ABOVE_STRETCHED, "block w-fit max-w-full min-w-0"),
								})
									.attr("title", trace.userId)
									.children(
										Typography(h, { size: "xs", mono: true, truncate: true }).children(
											trace.userId,
										),
									),
							),
						),
					]
				: [],
			TableCell(
				h,
				typographyClass({ numeric: true, className: "text-right whitespace-nowrap" }),
			).children(
				Option.isSome(span)
					? formatDuration(Num.divideUnsafe(trace.durationMicros, 1000))
					: emptyMark(h),
			),
			TableCell(h, "text-right").children(
				Option.match(span, {
					onNone: (): View.Content<M> => emptyMark(h),
					onSome: ({ traceId, spanId }): View.Content<M> =>
						BadgeLink(h, {
							href: hrefOf(
								AppRoute.Trace({
									traceId,
									// The span that failed, so the trace opens on it.
									search: { spanId, t: trace.timestamp },
								}),
							),
							variant: "trace",
							pill: true,
							mono: true,
							size: "dense",
							className: STRETCHED_LINK,
						})
							.attrs({ "aria-label": `Open trace ${traceId}`, [ROW_LINK_ATTRIBUTE]: "" })
							.children(TruncatedId(h, { value: traceId, length: 12, ellipsis: true })),
				}),
			),
		)
}

/** Sampled occurrences, newest first; a row opens its trace. */
export const OccurrencesTable = <M>(
	h: Html.H<M>,
	traces: ReadonlyArray<ErrorIssueSampleTrace>,
	clock: Clock,
	options: OccurrenceTableOptions,
) =>
	traces.length === 0
		? Empty(h).children(
				EmptyHeader(h).children(
					EmptyTitle(h).children("No samples in this window"),
					EmptyDescription(h).children(
						"This fingerprint was not seen in this window. Widen the time range to find traces to open.",
					),
				),
			)
		: Table(h).children(
				TableHeader(h).children(
					TableRow(h).children(
						TableHead(h, ["Time"]),
						options.columns.service ? [TableHead(h, ["Service"])] : [],
						options.columns.message ? [TableHead(h, ["Message"])] : [],
						options.columns.environment ? [TableHead(h, ["Environment"])] : [],
						options.columns.release ? [TableHead(h, ["Release"])] : [],
						options.columns.user ? [TableHead(h, ["User"])] : [],
						TableHead(h, ["Duration"], "text-right"),
						TableHead(h, ["Trace"], "text-right"),
					),
				),
				TableBody(h).children(
					Arr.map(traces, (trace, index) => occurrenceRow(h, trace, index, clock, options)),
				),
			)
