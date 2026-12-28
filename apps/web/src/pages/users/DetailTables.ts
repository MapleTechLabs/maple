import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatDuration, formatLatency, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { getHttpInfo, httpStatusTextClass } from "@maple/ui/lib/http"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyMessage,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { HttpSpanLabel } from "@maple/views/kit/HttpSpanLabel"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { SeverityBadge } from "@maple/views/kit/logs/SeverityBadge"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/kit/column.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { WORKFLOW_LABEL } from "../../kit/issue-workflow"
import { McpClientIcon, McpKindTag } from "../../kit/McpClient"
import { ListRelativeTime } from "../../kit/RelativeTime"
import { SectionHeading } from "../../kit/SectionHeading"
import { Th, ToolTable, ToolTableBody, ToolTableHead, ToolTableRow } from "../../kit/ToolTable"
import { WorkflowStateIcon } from "../../kit/WorkflowStateIcon"
import { countryFlag, countryLabel } from "../analytics/model/labels"
import type { UserDetail, UserEvent, UserOperation, UserSession, UserTrace } from "./data"
import { foldEvents, foldTraces, isLiveSession, isMcpListCut, titleAttributes } from "./data"
import { deviceMarks, deviceName } from "./DeviceMarks"

// The user page's tables: one per tab, newest first, each row opening the replay, trace or page
// it came from, with a footer that counts what is shown and loads more.

export type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** Where a tab's list stands past the rows on screen; absent when they are all there is. */
export type Paging<M> = Readonly<{
	hasMore: boolean
	isLoading: boolean
	isFailed: boolean
	isCapped?: boolean
	onLoadMore: M
}>

/** A tab with no rows in the window. */
export const noRows = <M>(h: Html.H<M>, text: string) => EmptyMessage(h, { dashed: true }).children(text)

/** A tab the org's warehouse cannot answer: said plainly, never demo rows. */
const unavailableTab = <M>(h: Html.H<M>, iconName: IconName, title: string, description: string) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, iconName)),
			EmptyTitle(h).children(title),
			EmptyDescription(h).children(description),
		),
	)

/** Errors carry the user that hit them only from the release that added it; earlier ones never do. */
const ATTRIBUTION_NOTE = "Errors recorded before user tracking carry no user."

/** Where this warehouse has no per-user rollup (it has not applied migration 0056): no count to show. */
const UNINDEXED_DESCRIPTION =
	"This warehouse does not index requests and logs per user yet. Apply the latest ClickHouse migration to see them here."

/** A table over its footer: how many of the window's rows it shows, and the way to more. */
const pagedTable = <M>(
	h: Html.H<M>,
	table: View.Content<M>,
	options: Readonly<{ shown: number; total: number; noun: string; paging?: Paging<M> | undefined }>,
) =>
	VStack(h, { gap: "0", className: "min-w-0" }).children(
		table,
		ListFooter(h, {
			shown: options.shown,
			total: options.paging?.isCapped === true ? undefined : options.total,
			noun: options.noun,
			...options.paging,
			className: "border-t border-border-subtle",
		}),
	)

// --- cells --------------------------------------------------------------------------------------

const cellText = <M>(
	h: Html.H<M>,
	value: string,
	className: string,
	options: Readonly<{
		tone?: "foreground" | "soft" | "muted" | "error" | "warning"
		mono?: boolean
		right?: boolean
	}> = {},
) =>
	Typography(h, {
		size: "xs",
		mono: options.mono ?? true,
		numeric: true,
		truncate: true,
		tone: options.tone ?? "foreground",
		as: "span",
		className: cn(className, options.right === true && "text-right"),
	})
		// A text cell that truncates keeps its whole value on hover; figures never need it.
		.attr("title", options.right === true ? undefined : value)
		.children(value)

/** A right-aligned count, quiet at zero. */
const countCell = <M>(h: Html.H<M>, count: number, className: string, tone?: "error") =>
	cellText(h, formatNumber(count), className, {
		right: true,
		mono: false,
		tone: count === 0 ? "muted" : (tone ?? "foreground"),
	})

const TIME_LANE = "w-28 shrink-0"

/** When a row happened, to the second: a run of rows all "3d ago" says nothing about their order. */
const timeCell = <M>(h: Html.H<M>, atMs: number, clock: Clock) =>
	h.span.class(TIME_LANE).children(
		Timestamp(h, {
			value: atMs,
			timeZone: clock.timeZone,
			nowMs: clock.nowMs,
			label: formatTimestampInTimezone(atMs, { timeZone: clock.timeZone, hourCycle: "h23" }),
			className: typographyClass({ size: "xs", tone: "muted" }),
		}),
	)

/** How long ago a summary row was last seen. */
const agoCell = <M>(h: Html.H<M>, atMs: number, clock: Clock, className: string) =>
	h.span.class(className).children(
		ListRelativeTime(h, {
			value: atMs,
			nowMs: clock.nowMs,
			timeZone: clock.timeZone,
			className: typographyClass({ size: "xs", tone: "muted" }),
		}),
	)

/** The Service lane: wide enough for most names, and the full name on hover for longer ones. */
const SERVICE_LANE = "w-40 shrink-0"

const serviceCell = <M>(h: Html.H<M>, service: string) =>
	ServiceLabel(h, { serviceName: service, size: "xs", className: SERVICE_LANE })

/** How many consecutive rows one row stands for. */
const repeatBadge = <M>(h: Html.H<M>, count: number) =>
	count === 1
		? []
		: [
				Badge(h, { variant: "muted", size: "sm", className: "shrink-0 tabular-nums" }).children(
					`×${formatNumber(count)}`,
				),
			]

const FLEX_LANE = "w-0 min-w-0 flex-1"
const OPEN_LANE = "w-16 shrink-0"

/** What a click on the row opens, at its end; an empty lane for a row that opens nothing. */
const openCell = <M>(h: Html.H<M>, opens: Readonly<{ icon: IconName; label: string }> | null) =>
	HStack(h, { gap: "1.5", justify: "end", as: "span", className: OPEN_LANE }).children(
		opens === null
			? []
			: [
					Icon(h, opens.icon, { size: 12, className: "text-primary" }),
					Typography(h, { size: "xs", tone: "primary", as: "span" }).children(opens.label),
				],
	)

const openHead = <M>(h: Html.H<M>) => h.span.class(OPEN_LANE).attr("aria-hidden", "true")

// --- sessions -----------------------------------------------------------------------------------

const DEVICE_LANE = "ml-2 w-28 shrink-0"
const COUNTRY_LANE = "w-6 shrink-0"

const sessionDevice = <M>(h: Html.H<M>, session: UserSession) => {
	const name = deviceName(session)
	return HStack(h, { gap: "2", as: "span", className: cn(DEVICE_LANE, "min-w-0 overflow-hidden") })
		.attrs(name === "" ? {} : { role: "img", ...tooltipTrigger(name), "aria-label": name })
		.children(deviceMarks(h, session))
}

const sessionCountry = <M>(h: Html.H<M>, country: string) => {
	const flag = countryFlag(country)
	return flag === undefined
		? h.span.class(COUNTRY_LANE)
		: h.span
				.attrs({
					class: COUNTRY_LANE,
					role: "img",
					"aria-label": countryLabel(country),
					...tooltipTrigger(countryLabel(country)),
				})
				.children(flag)
}

export const sessionsBody = <M>(
	h: Html.H<M>,
	detail: UserDetail,
	clock: Clock,
	paging: Paging<M> | undefined,
) =>
	Arr.isReadonlyArrayEmpty(detail.sessions)
		? noRows(h, "No recorded sessions from this user in this window")
		: pagedTable(
				h,
				ToolTable(h).children(
					ToolTableHead(h).children(
						Th(h, { label: "Started", width: TIME_LANE }),
						Th(h, { label: "Landed on", width: columnClass({ min: "0" }) }),
						Th(h, { label: "Duration", width: "w-16 shrink-0", align: "right" }),
						Th(h, { label: "Pages", width: "w-12 shrink-0", align: "right" }),
						Th(h, { label: "Clicks", width: "w-12 shrink-0", align: "right" }),
						Th(h, { label: "Errors", width: "w-12 shrink-0", align: "right" }),
						Th(h, { label: "Device", width: DEVICE_LANE }),
						h.span.class(COUNTRY_LANE).attr("aria-hidden", "true"),
						openHead(h),
					),
					ToolTableBody(h).children(
						Arr.map(detail.sessions, (session) =>
							ToolTableRow(h, { href: session.href }).children(
								timeCell(h, session.startedMs, clock),
								HStack(h, { gap: "2", as: "span", className: FLEX_LANE }).children(
									isLiveSession(session, clock.nowMs) &&
										HStack(h, { gap: "1.5", as: "span", className: "shrink-0" }).children(
											StatusDot(h, { tone: "ok" }),
											Typography(h, { size: "xs", as: "span" }).children("Live"),
										),
									cellText(h, session.entry, "min-w-0", { tone: "soft" }),
								),
								cellText(h, formatDuration(session.durationMs), "w-16 shrink-0", {
									right: true,
									mono: false,
								}),
								countCell(h, session.pages, "w-12 shrink-0"),
								countCell(h, session.clicks, "w-12 shrink-0"),
								countCell(h, session.errors, "w-12 shrink-0", "error"),
								sessionDevice(h, session),
								sessionCountry(h, session.country),
								openCell(
									h,
									session.isRecorded
										? { icon: "MediaPlayIcon", label: "Watch" }
										: { icon: "ChevronRightIcon", label: "Open" },
								),
							),
						),
					),
				),
				{ shown: detail.sessions.length, total: detail.profile.sessions, noun: "sessions", paging },
			)

// --- errors -------------------------------------------------------------------------------------

/** The issue's workflow state as the errors hub draws it; a fingerprint not yet an issue says so. */
const issueStatus = <M>(h: Html.H<M>, status: UserDetail["issues"][number]["status"]) =>
	status === null
		? Typography(h, { size: "xs", tone: "muted", as: "span" }).children("Not an issue yet")
		: HStack(h, { gap: "1.5", as: "span" }).children(
				HStack(h, { align: "stretch", inline: true, as: "span" })
					.attr("aria-hidden", "true")
					.children(WorkflowStateIcon(h, status, 12)),
				Typography(h, { size: "xs", tone: "soft", truncate: true, as: "span" }).children(
					WORKFLOW_LABEL[status],
				),
			)

/** The issues the user hit, most hits first; each opens its issue page. */
export const errorsBody = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) => {
	if (detail.profile.issues === null)
		return unavailableTab(
			h,
			"CircleWarningIcon",
			"Errors are not linked to users here",
			"This warehouse's schema predates per-user errors. Apply the latest schema, and new errors name the user that hit them.",
		)
	if (Arr.isReadonlyArrayEmpty(detail.issues))
		return noRows(h, `This user hit no errors in this window. ${ATTRIBUTION_NOTE}`)
	return VStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted" }).children(ATTRIBUTION_NOTE),
		pagedTable(
			h,
			ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Issue", width: columnClass({ min: "0" }) }),
					Th(h, { label: "Service", width: SERVICE_LANE }),
					Th(h, { label: "Hits", width: "w-16 shrink-0", align: "right" }),
					Th(h, { label: "Last seen", width: "w-20 shrink-0 pl-2" }),
					Th(h, { label: "Status", width: "w-28 shrink-0" }),
				),
				ToolTableBody(h).children(
					Arr.map(detail.issues, (issue) =>
						ToolTableRow(
							h,
							issue.href === null
								? { className: "h-12" }
								: { href: issue.href, className: "h-12" },
						).children(
							VStack(h, { gap: "0", className: FLEX_LANE }).children(
								Typography(h, {
									size: "xs",
									mono: true,
									tone: "error",
									truncate: true,
								}).children(issue.type),
								Typography(h, { size: "2xs", tone: "muted", truncate: true })
									.attr("title", issue.message)
									.children(issue.message),
							),
							serviceCell(h, issue.service),
							countCell(h, issue.hits, "w-16 shrink-0"),
							agoCell(h, issue.lastSeenMs, clock, "w-20 shrink-0 pl-2"),
							h.span.class("w-28 shrink-0").children(issueStatus(h, issue.status)),
						),
					),
				),
			),
			{ shown: detail.issues.length, total: detail.profile.issues, noun: "issues" },
		),
	)
}

// --- traces -------------------------------------------------------------------------------------

/** A request this slow reads as a warning. */
const SLOW_MS = 2000

const latencyCell = <M>(h: Html.H<M>, ms: number) =>
	cellText(h, formatLatency(ms), "w-20 shrink-0", {
		right: true,
		mono: false,
		tone: ms >= SLOW_MS ? "warning" : "foreground",
	})

/** Endpoints the summary shows: enough to see what the user does, short of a second list. */
const TOP_ENDPOINTS = 8

/** Set off from the latency column beside it, so "P95" and "Last seen" don't read as one. */
const LAST_SEEN_LANE = "w-24 shrink-0 pl-4"

/** An endpoint as the requests under it are labelled: its method, host and route by the HTTP conventions. */
const endpointLabel = <M>(h: Html.H<M>, operation: UserOperation) =>
	HttpSpanLabel(h, {
		spanName: operation.name,
		spanAttributes: {
			"http.request.method": operation.method,
			"http.route": operation.route === "" ? "" : `${operation.host}${operation.route}`,
		},
		spanKind: operation.host === "" ? "Server" : "Client",
		textClassName: "text-xs",
	})

/** What the user calls, busiest first: requests, failures and latency per endpoint. */
const endpointsTable = <M>(h: Html.H<M>, operations: ReadonlyArray<UserOperation>, clock: Clock) =>
	ToolTable(h).children(
		ToolTableHead(h).children(
			Th(h, { label: "Endpoint", width: columnClass({ min: "0" }) }),
			Th(h, { label: "Service", width: SERVICE_LANE }),
			Th(h, { label: "Requests", width: "w-16 shrink-0", align: "right" }),
			Th(h, { label: "Failed", width: "w-16 shrink-0", align: "right" }),
			Th(h, { label: "P95", width: "w-20 shrink-0", align: "right" }),
			Th(h, { label: "Last seen", width: LAST_SEEN_LANE }),
		),
		ToolTableBody(h).children(
			Arr.map(operations, (operation) =>
				ToolTableRow(h, { href: operation.href }).children(
					h.span.class(FLEX_LANE).children(endpointLabel(h, operation)),
					serviceCell(h, operation.service),
					countCell(h, operation.requests, "w-16 shrink-0"),
					cellText(
						h,
						operation.errors === 0
							? EMPTY_VALUE
							: formatPercent(Num.divideUnsafe(operation.errors, operation.requests), {
									floor: 0.001,
								}),
						"w-16 shrink-0",
						{ right: true, mono: false, tone: operation.errors === 0 ? "muted" : "error" },
					),
					latencyCell(h, operation.p95Ms),
					agoCell(h, operation.lastSeenMs, clock, LAST_SEEN_LANE),
				),
			),
		),
	)

const STATUS_LANE = "w-14 shrink-0"

/** The HTTP status code in its colour, else the span's own outcome; an unset one says nothing. */
const statusCell = <M>(h: Html.H<M>, trace: UserTrace) => {
	const code = getHttpInfo({
		spanName: trace.rootSpan,
		spanAttributes: { ...trace.attributes },
		spanKind: trace.spanKind,
	})?.statusCode
	return code === null || code === undefined
		? cellText(h, trace.isError ? "Error" : trace.status === "Ok" ? "OK" : EMPTY_VALUE, STATUS_LANE, {
				right: true,
				mono: false,
				tone: trace.isError ? "error" : "muted",
			})
		: h.span
				.class(cn("text-right text-xs tabular-nums", STATUS_LANE, httpStatusTextClass(code)))
				.children(String(code))
}

/** The latest requests, repeats folded into one row that opens the run's slowest. */
const requestsTable = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	ToolTable(h).children(
		ToolTableHead(h).children(
			Th(h, { label: "Time", width: TIME_LANE }),
			Th(h, { label: "Request", width: columnClass({ min: "0" }) }),
			Th(h, { label: "Service", width: SERVICE_LANE }),
			Th(h, { label: "Status", width: STATUS_LANE, align: "right" }),
			Th(h, { label: "Duration", width: "w-20 shrink-0", align: "right" }),
		),
		ToolTableBody(h).children(
			Arr.map(foldTraces(detail.traces), ({ newest, slowest, count }) =>
				ToolTableRow(h, { href: slowest.href }).children(
					timeCell(h, newest.atMs, clock),
					HStack(h, { gap: "2", as: "span", className: FLEX_LANE }).children(
						HttpSpanLabel(h, {
							spanName: newest.rootSpan,
							spanAttributes: titleAttributes(newest.attributes),
							spanKind: newest.spanKind,
							textClassName: "text-xs",
						}),
						repeatBadge(h, count),
					),
					serviceCell(h, newest.service),
					statusCell(h, newest),
					latencyCell(h, slowest.durationMs),
				),
			),
		),
	)

/** One block of the Traces tab: its titled heading over its table. */
const requestSection = <M>(h: Html.H<M>, title: string, hint: string, body: View.Content<M>) =>
	VStack(h, { gap: "3", className: "min-w-0" }).children(SectionHeading(h, { as: "h3", title, hint }), body)

/** The user's requests: the endpoints they call most over the window, then every request. */
export const tracesBody = <M>(
	h: Html.H<M>,
	detail: UserDetail,
	clock: Clock,
	paging: Paging<M> | undefined,
) => {
	if (detail.profile.requests === null)
		return unavailableTab(
			h,
			"LayersIcon",
			"Requests are not indexed per user here",
			UNINDEXED_DESCRIPTION,
		)
	if (Arr.isReadonlyArrayEmpty(detail.traces)) return noRows(h, "No requests from this user in this window")
	const endpoints = Arr.take(detail.operations, TOP_ENDPOINTS)
	return VStack(h, { gap: "8", className: "min-w-0" }).children(
		Arr.isReadonlyArrayEmpty(endpoints)
			? []
			: [
					requestSection(
						h,
						"Top endpoints",
						detail.operationsSinceMs === null
							? "Busiest first over the whole window"
							: `Busiest first since ${formatTimestampInTimezone(detail.operationsSinceMs, { timeZone: clock.timeZone, hourCycle: "h23" })}, as this user sends too much to total the window`,
						endpointsTable(h, endpoints, clock),
					),
				],
		requestSection(
			h,
			"Requests",
			"Newest first, repeats folded",
			pagedTable(h, requestsTable(h, detail, clock), {
				shown: detail.traces.length,
				total: detail.profile.requests,
				noun: "requests",
				paging,
			}),
		),
	)
}

// --- logs ---------------------------------------------------------------------------------------

/** The user's log lines; one inside a trace opens it at its span. */
export const logsBody = <M>(
	h: Html.H<M>,
	detail: UserDetail,
	clock: Clock,
	paging: Paging<M> | undefined,
) => {
	if (detail.profile.logs === null)
		return unavailableTab(h, "FileIcon", "Logs are not indexed per user here", UNINDEXED_DESCRIPTION)
	if (Arr.isReadonlyArrayEmpty(detail.logs)) return noRows(h, "No logs from this user in this window")
	return pagedTable(
		h,
		ToolTable(h).children(
			ToolTableHead(h).children(
				Th(h, { label: "Time", width: TIME_LANE }),
				Th(h, { label: "Level", width: "w-14 shrink-0" }),
				Th(h, { label: "Message", width: columnClass({ min: "0" }) }),
				Th(h, { label: "Service", width: SERVICE_LANE }),
				openHead(h),
			),
			ToolTableBody(h).children(
				Arr.map(detail.logs, (log) =>
					ToolTableRow(h, log.href === null ? {} : { href: log.href }).children(
						timeCell(h, log.atMs, clock),
						h.span.class("w-14 shrink-0").children(SeverityBadge(h, { severity: log.severity })),
						cellText(h, log.body, FLEX_LANE),
						serviceCell(h, log.service),
						openCell(h, log.href === null ? null : { icon: "LayersIcon", label: "Trace" }),
					),
				),
			),
		),
		{ shown: detail.logs.length, total: detail.profile.logs, noun: "logs", paging },
	)
}

// --- events -------------------------------------------------------------------------------------

/** Properties a row spells out; the rest are counted, and every one is on hover. */
const SHOWN_PROPERTIES = 3

const propertyChip = <M>(h: Html.H<M>, property: UserEvent["properties"][number]) =>
	Typography(h, {
		size: "2xs",
		mono: true,
		tone: "muted",
		as: "span",
		truncate: true,
		className: "min-w-0 max-w-48 rounded-sm bg-surface-sunken px-1.5 py-0.5",
	}).children(
		`${property.key}=`,
		Typography(h, { size: "2xs", mono: true, tone: "soft", as: "span" }).children(
			property.value === "" ? '""' : property.value,
		),
	)

/** The page the event happened on and its properties; hovering lists them whole. */
const eventDetails = <M>(h: Html.H<M>, event: UserEvent) => {
	const { properties } = event
	const hidden = Num.subtract(properties.length, SHOWN_PROPERTIES)
	const listed = Arr.join(
		[
			...(event.pagePath === "" ? [] : [`page: ${event.host}${event.pagePath}`]),
			...Arr.map(properties, ({ key, value }) => `${key}: ${value}`),
		],
		"\n",
	)
	return HStack(h, { gap: "2", as: "span", className: cn(FLEX_LANE, "overflow-hidden") })
		.attrs(listed === "" ? {} : tooltipTrigger(listed, { title: event.name }))
		.children(
			event.pagePath !== "" &&
				// The page keeps its width; long properties give way first.
				Typography(h, {
					size: "xs",
					mono: true,
					tone: "soft",
					truncate: true,
					as: "span",
					className: "max-w-3/5 shrink-0",
				}).children(event.pagePath),
			Arr.map(Arr.take(properties, SHOWN_PROPERTIES), (property) => propertyChip(h, property)),
			hidden > 0 &&
				// Focusable, so the keyboard opens the list too.
				Typography(h, { size: "2xs", tone: "subtle", as: "span", className: "shrink-0" })
					.attrs({ tabindex: "0", role: "note", "aria-label": `${hidden} more: ${listed}` })
					.children(`+${hidden}`),
			listed === "" && Typography(h, { size: "xs", tone: "subtle", as: "span" }).children(EMPTY_VALUE),
		)
}

const EVENT_OPENS = {
	replay: { icon: "MediaPlayIcon", label: "Replay" },
	trace: { icon: "LayersIcon", label: "Trace" },
} as const satisfies Record<NonNullable<UserEvent["opens"]>, { icon: IconName; label: string }>

export const eventsBody = <M>(
	h: Html.H<M>,
	detail: UserDetail,
	clock: Clock,
	paging: Paging<M> | undefined,
) =>
	Arr.isReadonlyArrayEmpty(detail.events)
		? noRows(h, "No product events from this user in this window")
		: pagedTable(
				h,
				ToolTable(h).children(
					ToolTableHead(h).children(
						Th(h, { label: "Time", width: TIME_LANE }),
						Th(h, { label: "Event", width: "w-44 shrink-0" }),
						Th(h, { label: "Page and properties", width: columnClass({ min: "0" }) }),
						Th(h, { label: "Source", width: "w-16 shrink-0" }),
						openHead(h),
					),
					ToolTableBody(h).children(
						Arr.map(foldEvents(detail.events), ({ newest, count }) =>
							ToolTableRow(h, newest.href === null ? {} : { href: newest.href }).children(
								timeCell(h, newest.atMs, clock),
								HStack(h, { gap: "2", as: "span", className: "w-44 shrink-0" }).children(
									Typography(h, {
										size: "xs",
										weight: "medium",
										truncate: true,
										as: "span",
									})
										.attr("title", newest.name)
										.children(newest.name),
									repeatBadge(h, count),
								),
								eventDetails(h, newest),
								h.span
									.attrs({
										class: "w-16 shrink-0",
										...(newest.service !== "" &&
											tooltipTrigger(`Sent by ${newest.service}`)),
									})
									.children(Badge(h, { variant: "tag" }).children(newest.source)),
								openCell(h, newest.opens === null ? null : EVENT_OPENS[newest.opens]),
							),
						),
					),
				),
				{ shown: detail.events.length, total: detail.profile.events, noun: "events", paging },
			)

// --- MCP ----------------------------------------------------------------------------------------

/** The user's MCP sessions on every MCP server; each row opens that server's session page. */
export const mcpBody = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	Arr.isReadonlyArrayEmpty(detail.mcpSessions)
		? noRows(h, "No MCP sessions from this user in this window")
		: VStack(h, { gap: "0", className: "min-w-0" }).children(
				ToolTable(h).children(
					ToolTableHead(h).children(
						Th(h, { label: "Started", width: TIME_LANE }),
						Th(h, { label: "Server", width: columnClass({ min: "0" }) }),
						Th(h, { label: "Client", width: "w-36 shrink-0" }),
						Th(h, { label: "Calls", width: "w-12 shrink-0", align: "right" }),
						Th(h, { label: "Failed", width: "w-12 shrink-0", align: "right" }),
						Th(h, { label: "Tools", width: "w-12 shrink-0", align: "right" }),
						Th(h, { label: "Duration", width: "w-16 shrink-0", align: "right" }),
					),
					ToolTableBody(h).children(
						Arr.map(detail.mcpSessions, (session) =>
							ToolTableRow(h, { href: session.href })
								.key(`${session.service}/${session.sessionId}`)
								.children(
									timeCell(h, session.firstSeenMs, clock),
									ServiceLabel(h, {
										serviceName: session.service,
										size: "xs",
										className: "w-0 flex-1",
									}),
									HStack(h, { gap: "2", as: "span", className: "w-36 shrink-0" }).children(
										McpClientIcon(h, session.client, 12),
										Typography(h, { size: "xs", truncate: true, as: "span" }).children(
											session.client,
										),
										McpKindTag(h, session.kind),
									),
									countCell(h, session.calls, "w-12 shrink-0"),
									countCell(h, session.errors, "w-12 shrink-0", "error"),
									countCell(h, session.tools, "w-12 shrink-0"),
									cellText(
										h,
										formatLatency(Num.subtract(session.lastSeenMs, session.firstSeenMs)),
										"w-16 shrink-0",
										{ right: true, mono: false, tone: "muted" },
									),
								),
						),
					),
				),
				isMcpListCut(detail)
					? ListFooter(h, {
							shown: detail.mcpSessions.length,
							noun: "MCP sessions",
							isCapped: true,
							className: "border-t border-border-subtle",
						})
					: null,
			)
