/** A sessions list row: a stretched link opens it, its org button and tag pills filter. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { SessionTag } from "@maple/domain/query-engine"
import { countLabel, EMPTY_VALUE } from "@maple/ui/lib/format"
import { nonZeroOr } from "@maple/ui/lib/number"
import { hostFromUrl } from "@maple/ui/lib/replay"
import { formatSessionDuration, isSessionLive, sessionDurationMs } from "@maple/ui/lib/replay-format"
import { cn } from "@maple/ui/lib/utils"
import { Badge, BadgeButton } from "@maple/views/kit/Display"
import { ErrorCountPill } from "@maple/views/kit/ErrorCountPill"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { HStack } from "@maple/views/kit/Stack"
import { ROW_LINK_LIFT, RowLink } from "@maple/views/kit/Table"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import type { SessionListItem, SessionRow } from "./session-row"
import {
	SESSION_TAG_DESCRIPTIONS,
	SESSION_TAG_LABELS,
	SESSION_TAG_ORDER,
	SESSION_TAG_VARIANT,
} from "./session-tags"
import { browserIconFor, deviceIconFor, LivePill } from "../../kit/SessionMarks"
import { RelativeTime } from "../../kit/RelativeTime"

export const COLUMNS = {
	org: "hidden w-44 shrink-0 @3xl:flex",
	tags: "hidden w-40 shrink-0 @2xl:flex",
	activity: "hidden w-[12.5rem] shrink-0 @5xl:flex",
	device: "hidden w-[6.5rem] shrink-0 @6xl:flex",
	signals: "hidden w-[10rem] shrink-0 @2xl:flex",
	time: "hidden w-24 shrink-0 justify-end @2xl:flex",
} as const

export type SessionsListOptions<M> = Readonly<{
	items: ReadonlyArray<SessionListItem>
	nowMs: number
	timeZone: string
	durationP95?: number | undefined
	sessionHref: (session: SessionRow) => string
	onToggleRun: (key: string) => M
	onFilterTag?: ((tag: SessionTag) => M) | undefined
	onFilterGroup?: ((group: string) => M) | undefined
}>

export const ColumnHeader = <M>(h: Html.H<M>) =>
	Eyebrow(h, { as: "div", className: "hidden items-center gap-4 border-b px-3 py-1.5 @2xl:flex" }, [
		h.span.class("min-w-0 flex-1").children("User"),
		h.span.class(COLUMNS.org).children("Org"),
		h.span.class(COLUMNS.tags).children("Tags"),
		h.span.class(COLUMNS.activity).children("Activity"),
		h.span.class(COLUMNS.device).children("Device"),
		h.span.class(COLUMNS.signals).children("Signals"),
		h.span.class(COLUMNS.time).children("Started"),
	])

const identityLabel = (session: SessionRow): string =>
	session.userName || session.userEmail || session.userId || "Anonymous"

const OrgButton = <M>(h: Html.H<M>, name: string, onFilter: ((group: string) => M) | undefined) => {
	const look = { size: "xs", weight: "medium", tone: "foreground" } as const
	if (onFilter === undefined)
		return Typography(h, { ...look, truncate: true, className: "min-w-0" }).children(name)
	return TextLinkButton(h, { ...look, className: cn("block min-w-0 truncate text-left", ROW_LINK_LIFT) })
		.attrs(tooltipTrigger(`Only sessions from ${name}`))
		.on("click", onFilter(name))
		.children(name)
}

const SessionTags = <M>(
	h: Html.H<M>,
	tags: ReadonlyArray<SessionTag>,
	onFilter: ((tag: SessionTag) => M) | undefined,
) =>
	Arr.map(
		Arr.filter(SESSION_TAG_ORDER, (tag) => tags.includes(tag)),
		(tag) =>
			onFilter === undefined
				? Badge(h, { pill: true, size: "xs", variant: SESSION_TAG_VARIANT[tag] })
						.attr("title", SESSION_TAG_DESCRIPTIONS[tag])
						.children(SESSION_TAG_LABELS[tag])
				: BadgeButton(h, {
						pill: true,
						size: "xs",
						variant: SESSION_TAG_VARIANT[tag],
						className: cn(
							"hover:ring-1 active:ring-1 hover:ring-border active:ring-border",
							ROW_LINK_LIFT,
						),
					})
						.attrs(tooltipTrigger(`${SESSION_TAG_DESCRIPTIONS[tag]}. Click to filter.`))
						.on("click", onFilter(tag))
						.children(SESSION_TAG_LABELS[tag]),
	)

const SessionBadges = <M>(h: Html.H<M>, session: SessionRow): View.Children<M> => [
	session.errorCount > 0 ? ErrorCountPill(h, { count: session.errorCount }) : null,
	session.traceCount > 0
		? Badge(h, { variant: "meta", pill: true, size: "xs", className: "tabular-nums" }).children(
				countLabel(session.traceCount, "trace"),
			)
		: null,
	session.recorded === "false"
		? Badge(h, { variant: "meta", pill: true, size: "xs", className: "border-dashed" }).children(
				"Transcript only",
			)
		: null,
]

const LongBadge = <M>(h: Html.H<M>, p95: number) =>
	Badge(h, { variant: "secondary", pill: true, size: "xs", className: "self-center" })
		.attr("title", `Longer than 95% of sessions in this view (p95: ${formatSessionDuration(p95)})`)
		.children("long")

const StartedAt = <M>(
	h: Html.H<M>,
	options: SessionsListOptions<M>,
	session: SessionRow,
	className: string,
) =>
	RelativeTime(h, {
		value: session.startTime,
		nowMs: options.nowMs,
		timeZone: options.timeZone,
		variant: "orDate",
		className,
	})

/** A column over the row's link that keeps its hover hints: the same link, out of the tab order. */
const LinkColumn = <M>(h: Html.H<M>, href: string, className: string) =>
	h.a.attrs({ href, tabindex: "-1", class: cn(ROW_LINK_LIFT, className) })

/** The user column: name, then email or entry page; below @2xl the other columns stack under it. */
const UserColumn = <M>(
	h: Html.H<M>,
	options: SessionsListOptions<M>,
	session: SessionRow,
	muted: boolean,
) => {
	const label = identityLabel(session)
	const entry = hostFromUrl(session.urlInitial)
	const secondary = session.userEmail && session.userEmail !== label ? session.userEmail : entry
	const identity = RowLink(h, {
		href: options.sessionHref(session),
		label: `Open session from ${label}`,
		className: "block min-w-0",
	}).children(
		HStack(h, { gap: "2", className: ROW_LINK_LIFT }).children(
			Typography(h, {
				size: "sm",
				weight: "medium",
				truncate: true,
				tone: muted ? "muted" : undefined,
				className: "min-w-0",
			})
				.attr("title", label)
				.children(label),
			isSessionLive(session, options.nowMs) ? LivePill(h, true) : null,
			StartedAt(
				h,
				options,
				session,
				"ml-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground @2xl:hidden",
			),
		),
		TruncatedText(
			h,
			{
				text: entry,
				mono: secondary === entry,
				className: typographyClass({
					size: "xs",
					tone: "muted",
					className: cn("mt-0.5", ROW_LINK_LIFT),
				}),
			},
			[secondary],
		),
	)
	return h.div
		.class("min-w-0 flex-1 overflow-hidden")
		.children(
			identity,
			h.div
				.class(
					cn(
						"mt-1.5 flex flex-wrap items-center gap-1.5",
						session.groupName ? "@3xl:hidden" : "@2xl:hidden",
					),
				)
				.children(
					session.groupName ? OrgButton(h, session.groupName, options.onFilterGroup) : null,
					h.div
						.class("contents @2xl:hidden")
						.children(
							SessionTags(h, session.tags, options.onFilterTag),
							SessionBadges(h, session),
						),
				),
		)
}

const DeviceColumn = <M>(h: Html.H<M>, session: SessionRow, href: string) =>
	LinkColumn(h, href, cn(COLUMNS.device, "items-center gap-2.5")).children(
		h.span
			.class("shrink-0")
			.attr(
				"title",
				`${session.browserName || "Unknown"}${session.osName ? ` · ${session.osName}` : ""}`,
			)
			.children(Icon(h, browserIconFor(session.browserName), { className: "size-4" })),
		Typography(h, { tone: "muted", className: "shrink-0" })
			.attr("title", session.deviceType || "desktop")
			.children(Icon(h, deviceIconFor(session.deviceType), { className: "size-4" })),
		session.country
			? Typography(h, { size: "xs", tone: "muted", truncate: true }).children(session.country)
			: null,
	)

/** One session; the columns sit above the stretched link. */
export const SessionListRow = <M>(
	h: Html.H<M>,
	options: SessionsListOptions<M>,
	session: SessionRow,
	lowSignal: boolean,
) => {
	const durationMs = sessionDurationMs(session)
	const p95 = options.durationP95
	const href = options.sessionHref(session)
	return SelectableRow(h, {
		isSelected: false,
		className: cn(
			"group relative flex w-full items-center gap-3 border-b border-border px-3 hover:bg-surface-sunken active:bg-surface-sunken @2xl:gap-4",
			lowSignal ? "py-1.5" : "py-2.5",
		),
	}).children(
		session.errorCount > 0
			? h.span.class("absolute inset-y-0 left-0 w-[3px] bg-severity-error").attr("aria-hidden", "true")
			: null,
		UserColumn(h, options, session, lowSignal || session.recorded === "false"),
		h.div
			.class(cn(COLUMNS.org, "min-w-0 items-center"))
			.children(
				session.groupName
					? OrgButton(h, session.groupName, options.onFilterGroup)
					: Typography(h, { size: "xs", tone: "faint" }).children(EMPTY_VALUE),
			),
		h.div
			.class(cn(COLUMNS.tags, "flex-wrap items-center gap-1"))
			.children(SessionTags(h, session.tags, options.onFilterTag)),
		LinkColumn(
			h,
			href,
			cn(COLUMNS.activity, "flex-wrap content-center items-baseline gap-x-2 gap-y-0.5"),
		).children(
			h.span
				.class(
					cn(
						"whitespace-nowrap text-sm font-semibold tabular-nums",
						lowSignal && typographyClass({ tone: "muted", weight: "normal" }),
					),
				)
				.children(formatSessionDuration(durationMs)),
			p95 !== undefined && p95 > 0 && durationMs !== null && durationMs > p95
				? LongBadge(h, p95)
				: null,
			Typography(h, { size: "xs", tone: "muted", className: "whitespace-nowrap" }).children(
				countLabel(nonZeroOr(session.pageViews, 1), "page"),
				" · ",
				countLabel(session.clickCount, "click"),
			),
		),
		DeviceColumn(h, session, href),
		h.div
			.class(cn(COLUMNS.signals, "flex-wrap content-center items-center gap-1.5"))
			.children(SessionBadges(h, session)),
		LinkColumn(h, href, cn(COLUMNS.time, "items-center")).children(
			StartedAt(
				h,
				options,
				session,
				typographyClass({ size: "xs", tone: "muted", className: "whitespace-nowrap" }),
			),
		),
	)
}
