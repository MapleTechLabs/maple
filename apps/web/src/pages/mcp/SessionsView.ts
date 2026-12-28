import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { McpSessionItem, McpSessionRequestItem } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-client"
import { formatLatency, formatNumber, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { TextLink } from "@maple/views/kit/TextLink"
import { Icon } from "@maple/views/kit/Icon"
import { LaneLink } from "@maple/views/kit/LaneLink"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { ROW_LINK_LIFT, RowLink } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { formatDurationNs } from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Array as Arr } from "effect"
import { RelativeTime } from "../../kit/RelativeTime"
import { formatClock } from "../../kit/timezone-zones"
import type { SessionData, SessionsData } from "../../queries/mcp"
import { StatRail, StatRailItem } from "../../kit/StatRail"
import {
	ShareCell,
	Th,
	ToolTable,
	ToolTableBody,
	ToolTableFooter,
	ToolTableHead,
	ToolTableRow,
} from "../../kit/ToolTable"
import {
	Attr,
	ClientIcon,
	DurationMeterCell,
	HeadingNote,
	IdCell,
	KindTag,
	LastSeenCell,
	type McpChartEnv,
	McpPlot,
	McpScopeRow,
	NumberCell,
	RESULT_LANE,
	ResultCell,
	SectionTitle,
} from "./McpKit"
import {
	linkedAgentSessions,
	medianLengthMs,
	type SessionTool,
	sessionCalls,
	sessionLengthMs,
	sessionToolsOf,
	sessionUserLabel,
} from "./sessions-data"

// A server's sessions and one session (Effect UI), ported from the Foldkit `page/mcp/view-sessions` (now deleted): requests grouped
// by session, each session its requests in order, linked to the Agent Session that made them.

export type SessionsBodyOptions<M> = Readonly<{
	env: McpChartEnv<M>
	toolbar: View.Content<M>
	scope: string
	isWaiting: boolean
	isFailingOnly: boolean
	/** A session's page; the row is a link to it. */
	sessionHref: (sessionId: string) => string
	/** The end user's page, for a session that names one. */
	userHref: (userId: string) => string
	nowMs: number
	timeZone: string
}>

const ArrowCell = <M>(h: Html.H<M>) =>
	HStack(h, {
		align: "center",
		justify: "end",
		as: "span",
		className: "w-3.5 shrink-0 text-foreground-subtle",
	}).children(Icon(h, "ArrowRightIcon", { size: 14 }))

const FailedCell = <M>(h: Html.H<M>, errors: number) =>
	NumberCell(
		h,
		formatNumber(errors),
		cn("w-14", errors > 0 ? "text-severity-error" : "text-foreground-subtle"),
	)

const USER_CELL = "hidden w-36 shrink-0 truncate @min-[950px]/panel:block"

/** Who the session belongs to: their name, else their id, linked to their user page; else nobody named. */
const UserCell = <M>(
	h: Html.H<M>,
	user: string | null,
	userName: string | null,
	userHref: (userId: string) => string,
) =>
	user === null
		? h.span
				.class(cn(USER_CELL, "text-foreground-subtle font-mono text-xs"))
				.children(sessionUserLabel(user, userName))
		: TextLink(h, {
				href: userHref(user),
				tone: "foreground",
				isMono: true,
				size: "xs",
				className: cn(USER_CELL, ROW_LINK_LIFT),
			})
				.attr("title", `Open user ${user}`)
				.children(sessionUserLabel(user, userName))

const SessionRow = <M>(h: Html.H<M>, row: McpSessionItem, options: SessionsBodyOptions<M>) =>
	ToolTableRow(h, { className: "relative" })
		.key(row.sessionId)
		.children(
			RowLink(h, { href: options.sessionHref(row.sessionId), label: `Open session ${row.sessionId}` }),
			row.source === "issued"
				? h.span
						.class("w-0 min-w-0 flex-1 truncate font-mono text-xs text-foreground")
						.children(row.sessionId)
				: // Who it was only while the User column is hidden in a narrow panel.
					HStack(h, {
						gap: "2",
						align: "baseline",
						shrink: true,
						grow: true,
						as: "span",
						className: "w-0 font-mono text-xs",
					}).children(
						h.span
							.class("truncate text-foreground @min-[950px]/panel:hidden")
							.children(sessionUserLabel(row.user, row.userName)),
						Typography(h, { size: "2xs", tone: "subtle", className: "shrink-0" }).children(
							"user session",
						),
					),
			UserCell(h, row.user, row.userName, options.userHref),
			HStack(h, {
				gap: "2",
				align: "center",
				as: "span",
				className: "w-44 shrink-0 font-mono text-xs",
			}).children(
				ClientIcon(h, row.client, 12),
				Typography(h, { truncate: true }).children(row.client),
				KindTag(h, row.kind),
			),
			NumberCell(h, formatNumber(row.calls), "w-14"),
			FailedCell(h, row.errors),
			NumberCell(
				h,
				formatNumber(row.tools),
				"hidden w-14 text-muted-foreground @min-[800px]/panel:block",
			),
			NumberCell(
				h,
				formatLatency(Num.subtract(row.lastSeenMs, row.firstSeenMs)),
				"hidden w-20 text-muted-foreground @min-[560px]/panel:block",
			),
			IdCell(
				h,
				RelativeTime(h, {
					value: row.firstSeenMs,
					variant: "orDate",
					nowMs: options.nowMs,
					timeZone: options.timeZone,
				}),
				"w-24 text-muted-foreground",
			),
			LastSeenCell(h, row.lastSeenMs, options.nowMs, options.timeZone),
			ArrowCell(h),
		)

const FootNote = <M>(h: Html.H<M>) => h.p.class("px-3 pt-3 font-prose text-xs text-muted-foreground")

/** The read of users' activity hit its limit, so older user sessions are missing or cut short. */
const ActivityCut = <M>(h: Html.H<M>, data: SessionsData) =>
	data.isUserActivityCut &&
	FootNote(h).children(
		"This window has more user activity than one read holds: the oldest user sessions are missing or cut short. Narrow the time range to see them.",
	)

/** The calls in no session: neither a session id nor a user to build one from. */
const PartialCoverage = <M>(h: Html.H<M>, data: SessionsData) =>
	data.inSession < data.toolCalls &&
	FootNote(h).children(
		`${formatNumber(Num.subtract(data.toolCalls, data.inSession))} of ${formatNumber(data.toolCalls)} tool calls carry neither `,
		Attr(h, "mcp.session.id"),
		" nor ",
		Attr(h, "user.id"),
		", so they belong to no session.",
	)

const SessionsOverview = <M>(h: Html.H<M>, data: SessionsData, options: SessionsBodyOptions<M>) => {
	const { totals } = data
	const median = medianLengthMs(data.sessions)
	return [
		StatRail(h, { columns: 4, isFlush: true }).children(
			StatRailItem(h, {
				eyebrow: "Sessions",
				value: formatNumber(totals.sessions),
				subline: `${formatNumber(totals.failingSessions)} with a failed call`,
			}),
			StatRailItem(h, {
				eyebrow: "Users",
				value: formatNumber(totals.users),
				subline: totals.users === 0 ? "no request names its user" : "from user.id",
			}),
			StatRailItem(h, {
				eyebrow: "Median length",
				value: median === undefined ? "–" : formatLatency(median),
				subline:
					data.sessions.length === 0
						? undefined
						: `of the latest ${formatNumber(data.sessions.length)}`,
			}),
			StatRailItem(h, {
				eyebrow: "Calls a session",
				value:
					totals.sessions === 0 ? "–" : Num.divideUnsafe(totals.calls, totals.sessions).toFixed(1),
				subline: `${formatNumber(totals.calls)} tool calls`,
			}),
		),
		McpPlot(h, options.env, {
			chartId: "mcp-sessions-activity",
			title: "Active sessions and users",
			rows: Arr.map(data.activity, (point) => ({
				bucket: formatWarehouseDateTime(point.bucket),
				sessions: point.sessions,
				users: point.users,
			})),
			series: [
				{ key: "sessions", label: "Sessions", token: "--primary" },
				{ key: "users", label: "Users", token: "--chart-2" },
			],
			format: "number",
			height: 180,
		}),
	] as const
}

/** The sessions list under the server header. */
export const SessionsBody = <M>(h: Html.H<M>, data: SessionsData, options: SessionsBodyOptions<M>) => {
	const { totals } = data
	const matching = options.isFailingOnly ? totals.failingSessions : totals.sessions
	return VStack(h).children(
		options.toolbar,
		McpScopeRow(
			h,
			options.scope,
			formatNumber(totals.sessions),
			`${pluralize(totals.sessions, "session")} · ${formatNumber(totals.users)} ${pluralize(totals.users, "user")}`,
		),
		SessionsOverview(h, data, options),
		h.section
			.attrs({
				"aria-label": "Sessions",
				class: "@container/panel min-w-0 px-(--page-gutter) pt-6 pb-6",
			})
			.children(
				SectionTitle(h, "Sessions", formatNumber(data.sessions.length)),
				ToolTable(h).children(
					ToolTableHead(h).children(
						Th(h, { label: "Session", width: "w-0 flex-1 min-w-0" }),
						Th(h, {
							label: "User",
							width: "w-36 shrink-0",
							hidden: "hidden @min-[950px]/panel:flex",
						}),
						Th(h, { label: "Client", width: "w-44 shrink-0" }),
						Th(h, { label: "Calls", width: "w-14 shrink-0", align: "right" }),
						Th(h, { label: "Failed", width: "w-14 shrink-0", align: "right" }),
						Th(h, {
							label: "Tools",
							width: "w-14 shrink-0",
							align: "right",
							hidden: "hidden @min-[800px]/panel:flex",
						}),
						Th(h, {
							label: "Length",
							width: "w-20 shrink-0",
							align: "right",
							hidden: "hidden @min-[560px]/panel:flex",
						}),
						Th(h, { label: "Started", width: "w-24 shrink-0", align: "right" }),
						Th(h, {
							label: "Last seen",
							width: "w-24 shrink-0",
							align: "right",
							hidden: "hidden @min-[800px]/panel:flex",
						}),
						h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
					),
					ToolTableBody(h, { isWaiting: options.isWaiting }).children(
						data.sessions.length === 0
							? FilteredEmpty(h, {
									noun: "sessions",
									description: "",
									className: "py-10 md:py-12",
								})
							: Arr.map(data.sessions, (row) => SessionRow(h, row, options)),
					),
				),
				ToolTableFooter(
					h,
					`${formatNumber(data.sessions.length)} latest of ${formatNumber(matching)}`,
					"· each row opens the session",
				),
				ActivityCut(h, data),
				PartialCoverage(h, data),
			),
	)
}

export type SessionBodyOptions = Readonly<{
	traceHref: (traceId: string, timeMs: number) => string
	agentSessionHref: (sessionId: string) => string
	toolHref: (tool: string) => string
	timeZone: string
}>

/** `+1.2s` from the session's first request; the first reads `start`. */
const offsetLabel = (ms: number): string => (ms <= 0 ? "start" : `+${formatLatency(ms)}`)

const RequestRow = <M>(
	h: Html.H<M>,
	row: McpSessionRequestItem,
	context: Readonly<{ startMs: number; max: number; options: SessionBodyOptions }>,
) =>
	ToolTableRow(h, { href: context.options.traceHref(row.traceId, row.timeMs) })
		.key(row.spanId)
		.children(
			NumberCell(
				h,
				offsetLabel(Num.subtract(row.timeMs, context.startMs)),
				"w-20 text-left text-muted-foreground",
			),
			HStack(h, {
				gap: "2",
				align: "baseline",
				shrink: true,
				grow: true,
				as: "span",
				className: "w-0 font-mono text-xs",
			}).children(
				row.method === "tools/call" && row.tool !== null
					? [
							Typography(h, { tone: "foreground", truncate: true }).children(row.tool),
							Typography(h, { size: "2xs", tone: "subtle", className: "shrink-0" }).children(
								"tools/call",
							),
						]
					: [Typography(h, { tone: "muted", truncate: true }).children(row.method)],
			),
			h.span
				.class(
					"hidden w-0 min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground @min-[800px]/panel:block",
				)
				.children(row.message ?? ""),
			DurationMeterCell(h, {
				durationNs: row.durationNs,
				max: context.max,
				isFailed: row.errorType !== null,
			}),
			ResultCell(h, row.errorType),
			IdCell(
				h,
				formatClock(row.timeMs, context.options.timeZone),
				"hidden w-14 text-foreground-subtle @min-[640px]/panel:block",
			),
			ArrowCell(h),
		)

const AgentSessionsPanel = <M>(h: Html.H<M>, data: SessionData, options: SessionBodyOptions) => {
	const linked = linkedAgentSessions(data.requests)
	return h.section
		.attrs({ "aria-label": "Agent sessions", class: "min-w-0 px-(--page-gutter) pt-6" })
		.children(
			SectionTitle(h, "Agent sessions", formatNumber(linked.length)),
			linked.length === 0
				? h.p
						.class("font-prose text-xs text-muted-foreground")
						.children(
							"No request carried an agent's trace. A client that sends its trace context in ",
							Attr(h, "params._meta"),
							" links each call to the Agent Session that made it.",
						)
				: HStack(h, { gap: "2", align: "stretch", wrap: true }).children(
						Arr.map(linked, (entry) =>
							LaneLink(h, {
								href: options.agentSessionHref(entry.sessionId),
								isSelected: false,
								className:
									"inline-flex max-w-full items-center gap-2 rounded-md border border-border px-2.5 py-1.5 font-mono text-xs hover:bg-surface-sunken active:bg-surface-sunken",
							})
								.key(entry.sessionId)
								.children(
									Icon(h, "SquareSparkleIcon", {
										size: 12,
										className: "shrink-0 text-muted-foreground",
									}),
									Typography(h, {
										tone: "foreground",
										mono: true,
										truncate: true,
									}).children(entry.sessionId),
									Typography(h, {
										size: "2xs",
										tone: "subtle",
										numeric: true,
										className: "shrink-0",
									}).children(
										`${formatNumber(entry.requests)} ${pluralize(entry.requests, "request")}`,
									),
									Icon(h, "ArrowRightIcon", {
										size: 12,
										className: "shrink-0 text-foreground-subtle",
									}),
								),
						),
					),
		)
}

const ToolRow = <M>(h: Html.H<M>, tool: SessionTool, max: number, options: SessionBodyOptions) => {
	const cells = [
		h.span
			.class(
				cn(
					"w-0 min-w-0 flex-1 truncate font-mono text-xs",
					tool.tool === null && "text-muted-foreground",
				),
			)
			.children(tool.tool ?? "no tool name"),
		ShareCell(h, {
			ratio: tool.calls,
			max,
			label: formatNumber(tool.calls),
			tone: { bar: "bg-primary", text: "text-foreground" },
		}),
		FailedCell(h, tool.errors),
		NumberCell(h, formatDurationNs(tool.durationNs), "w-20 text-muted-foreground"),
	] as const
	// A call naming no tool has no tool page to open.
	return tool.tool === null
		? ToolTableRow(h, {}).key("no-tool-name").children(cells, h.span.class("w-3.5 shrink-0"))
		: ToolTableRow(h, { href: options.toolHref(tool.tool) })
				.key(tool.tool)
				.children(cells, ArrowCell(h))
}

const ToolsPanel = <M>(h: Html.H<M>, data: SessionData, options: SessionBodyOptions) => {
	const tools = sessionToolsOf(data.requests)
	const max = Num.ReducerMax.combineAll([...Arr.map(tools, (tool) => tool.calls), 1])
	return h.section
		.attrs({ "aria-label": "Tools", class: "@container/panel min-w-0 px-(--page-gutter) pt-6" })
		.children(
			SectionTitle(h, "Tools", formatNumber(tools.length)),
			ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Tool", width: "w-0 flex-1 min-w-0" }),
					Th(h, { label: "Calls", width: "w-36 shrink-0", align: "right" }),
					Th(h, { label: "Failed", width: "w-14 shrink-0", align: "right" }),
					Th(h, { label: "Time", width: "w-20 shrink-0", align: "right" }),
					h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
				),
				ToolTableBody(h).children(
					tools.length === 0
						? EmptyMessage(h, { mono: true }).children("No tool calls in this session")
						: Arr.map(tools, (tool) => ToolRow(h, tool, max, options)),
				),
			),
		)
}

const RequestsPanel = <M>(h: Html.H<M>, data: SessionData, options: SessionBodyOptions) => {
	const startMs = data.requests[0]?.timeMs ?? 0
	const max = Num.ReducerMax.combineAll([...Arr.map(data.requests, (row) => row.durationNs), 1])
	return h.section
		.attrs({ "aria-label": "Requests", class: "@container/panel min-w-0 px-(--page-gutter) pt-6 pb-6" })
		.children(
			SectionTitle(h, "Requests", formatNumber(data.requests.length), HeadingNote(h, "in order")),
			ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Offset", width: "w-20 shrink-0" }),
					Th(h, { label: "Request", width: "w-0 flex-1 min-w-0" }),
					Th(h, {
						label: "Message",
						width: "w-0 flex-1 min-w-0",
						hidden: "hidden @min-[800px]/panel:flex",
					}),
					Th(h, { label: "Duration", width: "w-52 shrink-0", align: "right" }),
					Th(h, { label: "Result", width: RESULT_LANE }),
					Th(h, {
						label: "Time",
						width: "w-14 shrink-0",
						align: "right",
						hidden: "hidden @min-[640px]/panel:flex",
					}),
					h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
				),
				ToolTableBody(h).children(
					Arr.map(data.requests, (row) => RequestRow(h, row, { startMs, max, options })),
				),
			),
			ToolTableFooter(
				h,
				data.isTruncated
					? `First ${formatNumber(data.requests.length)} requests`
					: `${formatNumber(data.requests.length)} ${pluralize(data.requests.length, "request")}`,
				data.isTruncated
					? "· narrow the time range to read the rest · each row opens its trace"
					: "· each row opens its trace",
			),
		)
}

const SessionStats = <M>(h: Html.H<M>, data: SessionData) => {
	const calls = sessionCalls(data.requests)
	const failed = Arr.filter(calls, (row) => row.errorType !== null).length
	const callTime = Arr.reduce(calls, 0, (sum, row) => Num.sum(sum, row.durationNs))
	const requests = `${data.isTruncated ? "the first " : ""}${formatNumber(data.requests.length)} ${pluralize(data.requests.length, "request")}`
	return StatRail(h, { columns: 4, isFlush: true }).children(
		StatRailItem(h, {
			eyebrow: "Tool calls",
			value: formatNumber(calls.length),
			subline: `of ${requests}`,
		}),
		StatRailItem(h, {
			eyebrow: "Failed",
			value: formatNumber(failed),
			valueClassName: failed > 0 ? "text-severity-error" : undefined,
			subline:
				calls.length === 0
					? undefined
					: `${Num.round(Num.multiply(Num.divideUnsafe(failed, calls.length), 100), 0)}% of calls`,
		}),
		StatRailItem(h, {
			eyebrow: "Length",
			value: formatLatency(sessionLengthMs(data.requests)),
			subline: "first request to last",
		}),
		StatRailItem(h, {
			eyebrow: "Time in tools",
			value: formatDurationNs(callTime),
			subline:
				calls.length === 0
					? undefined
					: `${formatDurationNs(Num.divideUnsafe(callTime, calls.length))} a call`,
		}),
	)
}

/** One session under its header. */
export const SessionBody = <M>(h: Html.H<M>, data: SessionData, options: SessionBodyOptions) =>
	VStack(h).children(
		SessionStats(h, data),
		AgentSessionsPanel(h, data, options),
		ToolsPanel(h, data, options),
		RequestsPanel(h, data, options),
	)
