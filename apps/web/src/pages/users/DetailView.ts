import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import {
	countLabel,
	EMPTY_VALUE,
	formatDuration,
	formatLatency,
	formatNumber,
	formatPercent,
} from "@maple/ui/lib/format"
import { errorRateLevel } from "@maple/ui/lib/error-rate"
import { type Tone } from "@maple/ui/lib/tone"
import { formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { DetailRailGroup, DetailRailRow, DetailRailStats } from "@maple/views/kit/DetailRail"
import { Badge, Separator } from "@maple/views/kit/Display"
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyMessage,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { SeverityBadge } from "@maple/views/kit/logs/SeverityBadge"
import { Meter } from "@maple/views/kit/Meter"
import { Pressable } from "@maple/views/kit/Pressable"
import { DividedList } from "@maple/views/kit/Rule"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { ToneGlyph } from "@maple/views/kit/ToneGlyph"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/kit/column.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Order, String as Str, Option } from "effect"
import { dayKey, dayLabel } from "../../kit/day-label"
import { WORKFLOW_LABEL } from "../../kit/issue-workflow"
import { browserIconFor, osIconFor } from "../../kit/SessionMarks"
import { AppRoute, hrefOf } from "../../route"
import { DetailTitle } from "../../kit/DetailHeader"
import { type LinkTab, LinkTabStrip } from "../../kit/LinkTabStrip"
import { McpClientIcon, McpKindTag } from "../../kit/McpClient"
import { ListRelativeTime } from "../../kit/RelativeTime"
import { SectionHeading } from "../../kit/SectionHeading"
import { StatRail, StatRailItem } from "../../kit/StatRail"
import {
	Th,
	ToolTable,
	ToolTableBody,
	ToolTableFooter,
	ToolTableHead,
	ToolTableRow,
} from "../../kit/ToolTable"
import { WorkflowStateIcon } from "../../kit/WorkflowStateIcon"
import { ActivityCalendar, type ActivityCalendarOptions } from "./ActivityCalendar"
import type { ActivityItem, ActivityKind, UserDetail, UserProfile, UserTab } from "./data"
import { foldRepeats, namespacesOf, perUserText, USER_TABS, userLabel } from "./data"
import { UserAvatar } from "./ViewKit"

// `/users/$userId`: one end user's identity, then everything Maple holds for them, by tab.

/** The namespace the page is scoped to: the org pin, or one picked on this page. */
export type UserNamespaceScope<M> = Readonly<{
	active: string | null
	isPinned: boolean
	/** Scope to a namespace, or back to all of them; ignored while the pin is on. */
	onSelect: (namespace: string | null) => M
	/** Ends the org-global pin (`RequestedNamespacePin` with none). */
	onClearPin: M
}>

export type UserDetailOptions<M> = Readonly<{
	tab: UserTab
	namespace: UserNamespaceScope<M>
	nowMs: number
	timeZone: string
	hrefOf: (tab: UserTab) => string
	onSelectTab: (tab: UserTab) => M
	/** Drawn in place of the tab's rows while they load or after their read failed. */
	tabContent?: View.Content<M> | undefined
	/** The Activity tab's calendar over the last year; none draws no card. */
	calendar?: Omit<ActivityCalendarOptions<M>, "nowMs"> | undefined
}>

type Clock = Readonly<{ nowMs: number; timeZone: string }>

// --- header -------------------------------------------------------------------------------------

/** The page title block: avatar, name, then the ids and when they were last active. */
export const UserTitle = <M>(h: Html.H<M>, profile: UserProfile, clock: Clock) =>
	DetailTitle(h, {
		kind: ["User"],
		leading: UserAvatar(h, profile, "lg"),
		title: [userLabel(profile)],
		description: [
			HStack(h, { gap: "4", wrap: true, as: "span", className: "gap-y-1" }).children(
				profile.email === null || profile.email === userLabel(profile)
					? []
					: [titleFact(h, "EnvelopeIcon", [profile.email], "Email")],
				titleFact(
					h,
					"IdBadgeIcon",
					[Typography(h, { mono: true, tone: "soft", as: "span" }).children(profile.userId)],
					"user.id",
				),
				profile.groupId === null
					? []
					: [
							titleFact(
								h,
								"UsersIcon",
								[
									profile.groupName === null
										? Typography(h, { mono: true, as: "span" }).children(profile.groupId)
										: profile.groupName,
								],
								`group ${profile.groupId}`,
							),
						],
				HStack(h, { gap: "1.5", as: "span" }).children(
					StatusDot(h, { tone: "ok" }),
					"Seen",
					ListRelativeTime(h, {
						value: profile.lastSeenMs,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						className: "text-foreground-soft",
					}),
				),
			),
		],
	})

/** One fact under the user's name, led by its glyph; `title` names it on hover. */
const titleFact = <M>(
	h: Html.H<M>,
	iconName: IconName,
	content: ReadonlyArray<View.Content<M> | string>,
	title: string,
) =>
	HStack(h, { gap: "1.5", as: "span", className: "min-w-0" })
		.attr("title", title)
		.children(Icon(h, iconName, { size: 14, className: "shrink-0 text-foreground-subtle" }), content)

// --- tabs ---------------------------------------------------------------------------------------

const TAB_LABEL = {
	activity: "Activity",
	sessions: "Sessions",
	errors: "Errors",
	traces: "Traces",
	logs: "Logs",
	events: "Events",
	mcp: "MCP",
} satisfies { readonly [K in UserTab]: string }

const TAB_ICON = {
	activity: "UnorderedListIcon",
	sessions: "MediaPlayIcon",
	errors: "CircleWarningIcon",
	traces: "LayersIcon",
	logs: "FileIcon",
	events: "CursorPointerIcon",
	mcp: "PlugIcon",
} satisfies { readonly [K in UserTab]: IconName }

export const tabCount = (tab: UserTab, detail: UserDetail): number | undefined => {
	const { profile } = detail
	switch (tab) {
		case "activity":
			return undefined
		case "sessions":
			return profile.sessions
		case "errors":
			return profile.issues ?? undefined
		case "traces":
			// The tab lists entry-point requests, so its badge counts them, not distinct traces.
			return profile.requests ?? undefined
		case "logs":
			return profile.logs ?? undefined
		case "events":
			return profile.events
		case "mcp":
			return detail.activityPending === true ? undefined : detail.mcpSessions.length
	}
}

/** Activity, Sessions, Errors, Traces, Logs and Events, each a route with its count. */
export const UserTabs = <M>(h: Html.H<M>, detail: UserDetail, options: UserDetailOptions<M>) =>
	LinkTabStrip(
		h,
		"User sections",
		Arr.map(USER_TABS, (tab): LinkTab<M> => {
			const count = tabCount(tab, detail)
			return {
				key: tab,
				href: options.hrefOf(tab),
				label: TAB_LABEL[tab],
				icon: TAB_ICON[tab],
				count: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(count), formatNumber)),
				countTone: tab === "errors" && count !== undefined && count > 0 ? "error" : "muted",
				onClick: options.onSelectTab(tab),
				isCurrent: tab === options.tab,
				isRouteActive: tab === options.tab,
			}
		}),
		{ isDense: true },
	)

// --- stats --------------------------------------------------------------------------------------

/** A request figure the org's warehouse cannot answer: a dash, never a fake zero. */
const UNKNOWN = EMPTY_VALUE

/** Error hits that named the user across their issues; replay errors where errors carry no user. */
const errorsStat = <M>(h: Html.H<M>, profile: UserProfile) => {
	const hits = profile.issueHits ?? profile.errors
	return StatRailItem(h, {
		eyebrow: "Errors",
		value: formatNumber(hits),
		tone: hits > 0 ? "crit" : "neutral",
		subline:
			profile.issues === null
				? "in recorded sessions"
				: profile.issues === 0
					? "none named this user"
					: `across ${countLabel(profile.issues, "issue")}`,
		compact: true,
	})
}

const userStats = <M>(h: Html.H<M>, profile: UserProfile) =>
	StatRail(h, { columns: 5, isFlush: true, isOnPageGutter: true }).children(
		StatRailItem(h, {
			eyebrow: "Sessions",
			value: formatNumber(profile.sessions),
			subline:
				profile.sessions === 0
					? "no recorded sessions"
					: `${formatDuration(profile.recordedMs)} recorded`,
			compact: true,
		}),
		errorsStat(h, profile),
		StatRailItem(h, {
			eyebrow: "Requests",
			value: profile.requests === null ? UNKNOWN : formatNumber(profile.requests),
			subline:
				profile.requests === null
					? "no per-user request data"
					: profile.requests === 0
						? "no requests in this window"
						: profile.failedRate === null
							? "failure rate not available"
							: `${formatPercent(profile.failedRate)} failed`,
			tone: profile.failedRate === null ? "neutral" : errorRateLevel(profile.failedRate),
			spark: Arr.some(profile.activity, (count) => count > 0) ? profile.activity : undefined,
			compact: true,
		}),
		profile.p95Ms === null
			? StatRailItem(h, {
					eyebrow: "MCP calls",
					value: formatNumber(profile.mcpCalls),
					subline: profile.mcpCalls === 0 ? "no MCP tool calls" : "tool calls on MCP servers",
					compact: true,
				})
			: StatRailItem(h, {
					eyebrow: "P95 latency",
					value: formatLatency(profile.p95Ms),
					// The p95 spans every entry request, so the subline names that scope, not a route.
					subline: "over every request",
					compact: true,
				}),
		StatRailItem(h, {
			eyebrow: "Events",
			value: formatNumber(profile.events),
			subline: `${formatNumber(profile.distinctEvents)} distinct`,
			compact: true,
		}),
	)

// --- rail ---------------------------------------------------------------------------------------

/** A value in a rail row; the whole of it on hover, since long ids truncate. */
const railValue = <M>(h: Html.H<M>, value: string, mono = true) =>
	Typography(h, { size: "xs", mono, tone: "soft", truncate: true, as: "span" })
		.attr("title", value)
		.children(value)

/** A count or share in the rail: the UI face with tabular figures. */
const railNumber = <M>(h: Html.H<M>, value: string) =>
	Typography(h, { size: "xs", numeric: true, tone: "soft", as: "span" }).children(value)

/** The user's group over the window: its users' totals, still loading, failed, or not read. */
export type UserGroupStats<M = never> =
	| Readonly<{ users: number; activeToday: number; withErrors: number; sessions: number; requests: number }>
	| "loading"
	| Readonly<{ failure: LoadFailure; onRetry?: M }>
	| null

const shareOf = (count: number, of: number): string | undefined =>
	count === 0
		? undefined
		: `${formatPercent(Num.divideUnsafe(count, Num.ReducerMax.combine(1, of)))} of group`

/** The group's name, a link to its users, over its id when the name stands in for it. */
const groupHeading = <M>(
	h: Html.H<M>,
	groupId: string,
	groupName: string | null,
	groupHref: string | null,
) => {
	const label = groupName ?? groupId
	const isMono = groupName === null
	return VStack(h, { gap: "0.5", className: "min-w-0" }).children(
		Typography(h, { size: "sm", weight: "medium", mono: isMono, truncate: true }).children(
			groupHref === null
				? label
				: TextLink(h, { href: groupHref, tone: "inherit" })
						.attr("title", `Users in ${label}`)
						.children(label),
		),
		groupName === null
			? []
			: [
					Typography(h, { size: "2xs", mono: true, tone: "muted", truncate: true })
						.attr("title", groupId)
						.children(groupId),
				],
	)
}

/** The group's own numbers, so one user reads against the rest of their company. */
const groupFigures = <M>(
	h: Html.H<M>,
	label: string,
	stats: UserGroupStats<M>,
	groupHref: string | null,
	/** The group read covers what the page shows: no namespace picked here, or only the org pin. */
	isPageScope: boolean,
): ReadonlyArray<View.Content<M>> => {
	if (stats === null) return []
	if (stats === "loading") return [SkeletonLine(h, { width: "44" })]
	if ("failure" in stats)
		return [
			ErrorState(h, {
				failure: stats.failure,
				title: "Couldn't load the group's numbers",
				variant: "quiet",
				onRetry: stats.onRetry,
			}),
		]
	// The user is the group's only active one here: its numbers would only repeat theirs.
	if (stats.users <= 1 && isPageScope)
		return [
			Typography(h, { size: "xs", tone: "muted" }).children(
				"No one else in this group was active in this window",
			),
		]
	const activeShare = shareOf(stats.activeToday, stats.users)
	const errorShare = shareOf(stats.withErrors, stats.users)
	return [
		DetailRailStats(h, [
			{ label: "Users", value: formatNumber(stats.users) },
			{
				label: "Active 24h",
				value: formatNumber(stats.activeToday),
				...Option.match(Option.fromUndefinedOr(activeShare), {
					onNone: () => undefined,
					onSome: (activeShare) => ({ detail: activeShare }),
				}),
			},
			{
				label: "Hit an error",
				value: formatNumber(stats.withErrors),
				...Option.match(Option.fromUndefinedOr(errorShare), {
					onNone: () => undefined,
					onSome: (errorShare) => ({ detail: errorShare }),
				}),
				...(stats.withErrors > 0 && { tone: "error" as const }),
			},
			{ label: "Sessions per user", value: perUserText(Num.divideUnsafe(stats.sessions, stats.users)) },
		]),
		...(groupHref === null
			? []
			: [
					Typography(h, { size: "xs", truncate: true }).children(
						TextLink(h, { href: groupHref, tone: "muted" }).children(
							`See ${stats.users === 1 ? "the 1 user" : `all ${countLabel(stats.users, "user")}`} in ${label}`,
							Icon(h, "ArrowRightIcon", { size: 12 }),
						),
					),
				]),
	]
}

/** The user's group: who it is, then its numbers. Nothing for a user in no group. */
const groupSection = <M>(
	h: Html.H<M>,
	profile: UserProfile,
	stats: UserGroupStats<M>,
	groupHref: string | null,
	isPageScope: boolean,
): ReadonlyArray<View.Content<M>> =>
	profile.groupId === null
		? []
		: [
				DetailRailGroup(h, "Group").children(
					VStack(h, { gap: "2.5" }).children(
						groupHeading(h, profile.groupId, profile.groupName, groupHref),
						groupFigures(h, profile.groupName ?? profile.groupId, stats, groupHref, isPageScope),
					),
				),
			]

/** The browser's mark, or none for a browser without one (the globe fallback says nothing). */
const browserIconOf = (browser: string): IconName | undefined => {
	const name = browserIconFor(browser)
	return name === "GlobeIcon" ? undefined : name
}

const VERSION = /\s+v?(\d+)[\d.]*$/

/**
 * A browser or OS as its mark and major version ("Chrome 130" is the Chrome mark and 130); the name
 * when it has no mark. `isNamedWithoutVersion` puts the name beside a versionless mark, for the OS,
 * whose Apple mark covers both macOS and iOS.
 */
const platformMark = <M>(
	h: Html.H<M>,
	mark: IconName | undefined,
	name: string,
	isNamedWithoutVersion: boolean,
) => {
	if (mark === undefined)
		return Typography(h, { size: "xs", tone: "soft", truncate: true, as: "span" }).children(name)
	const version = VERSION.exec(name)?.[1]
	const detail = version ?? (isNamedWithoutVersion ? name : undefined)
	return HStack(h, { gap: "1", as: "span", inline: true }).children(
		Icon(h, mark, { className: "size-3.5" }).attr("aria-hidden", "true"),
		detail === undefined
			? []
			: [Typography(h, { size: "2xs", tone: "muted", numeric: true, as: "span" }).children(detail)],
	)
}

/**
 * One pill for the browser and the OS it ran on, since they describe one device; named on hover
 * and on focus. A device with only one half known draws that half alone.
 */
const deviceBadge = <M>(h: Html.H<M>, device: Readonly<{ browser: string; os: string }>) => {
	const browser =
		device.browser === "" ? [] : [platformMark(h, browserIconOf(device.browser), device.browser, false)]
	const os = device.os === "" ? [] : [platformMark(h, osIconFor(device.os), device.os, true)]
	const name = Arr.join(
		Arr.filter([device.browser, device.os], (part) => part !== ""),
		" on ",
	)
	return Badge(h, { variant: "outline", size: "lg", pill: true, className: "cursor-default gap-2" })
		.attrs({ "aria-label": name, role: "img", tabindex: "0" })
		.attrs(tooltipTrigger(name))
		.children(
			Arr.isReadonlyArrayEmpty(browser) || Arr.isReadonlyArrayEmpty(os)
				? [...browser, ...os]
				: [...browser, Separator(h, "vertical", "h-3"), ...os],
		)
}

/** The right rail: identity, the user's group, where their activity lives, traits and devices. */
export const UserRail = <M>(
	h: Html.H<M>,
	profile: UserProfile,
	clock: Clock,
	scope: UserNamespaceScope<M>,
	/** The directory filtered to the user's group; `null` draws the group as plain text. */
	groupHref: string | null = null,
	groupStats: UserGroupStats<M> = null,
) => {
	const namespaces = namespacesOf(profile)
	// One namespace is a fact about the user only when every service is in it; an unnamespaced
	// service alongside keeps the picker, which narrows the page to the named one.
	const [onlyNamespace] =
		namespaces.length === 1 &&
		Arr.every(profile.services, (service) => service.namespace === namespaces[0]?.name)
			? namespaces
			: []
	return h.aside
		.class("flex flex-col")
		.attr("aria-label", "User details")
		.children(
			DetailRailGroup(h, "Identity").children(
				DetailRailRow(h, { icon: "IdBadgeIcon", label: "user.id" }).children(
					railValue(h, profile.userId),
				),
				profile.email === null
					? []
					: [
							DetailRailRow(h, { icon: "EnvelopeIcon", label: "Email" }).children(
								railValue(h, profile.email, false),
							),
						],
				onlyNamespace === undefined
					? []
					: [
							DetailRailRow(h, { icon: "LayersIcon", label: "Namespace" }).children(
								railValue(h, onlyNamespace.name),
							),
						],
				DetailRailRow(h, { icon: "CalendarIcon", label: "First seen" }).children(
					ListRelativeTime(h, {
						value: profile.firstSeenMs,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						className: "text-xs text-foreground-soft",
					}),
				),
				profile.visitorIds.length === 0
					? []
					: [
							DetailRailRow(h, {
								icon: "FingerprintIcon",
								label: "Visitor ids",
								title: "Anonymous visitor ids identify() linked to this user at sign-in",
							}).children(railNumber(h, `${profile.visitorIds.length} before sign-in`)),
						],
				profile.location === null
					? []
					: [
							DetailRailRow(h, { icon: "GlobeIcon", label: "Location" }).children(
								railValue(h, profile.location, false),
							),
						],
			),
			groupSection(h, profile, groupStats, groupHref, scope.active === null || scope.isPinned),
			onlyNamespace === undefined ? [namespacesGroup(h, namespaces, scope)] : [],
			servicesGroup(h, profile, onlyNamespace !== undefined),
			DetailRailGroup(h, "Traits").children(
				Arr.isReadonlyArrayEmpty(profile.traits)
					? [
							Typography(h, { size: "xs", tone: "subtle" }).children(
								"No traits recorded for this user",
							),
						]
					: Arr.map(profile.traits, ([key, value]) =>
							// A trait key is the user's own name for it: the label sizes to it, the value truncates.
							DetailRailRow(h, {
								icon: "TagIcon",
								label: key,
								labelWidth: "minmax(88px, max-content)",
							}).children(railValue(h, value)),
						),
			),
			DetailRailGroup(h, "Devices").children(
				Arr.isReadonlyArrayEmpty(profile.devices)
					? [Typography(h, { size: "xs", tone: "subtle" }).children("no recorded sessions")]
					: Arr.map(profile.devices, (device) =>
							HStack(h, { gap: "2", className: "min-h-8 min-w-0" }).children(
								HStack(h, { as: "span", className: "min-w-0 flex-1" }).children(
									deviceBadge(h, device),
								),
								railNumber(h, countLabel(device.sessions, "session")),
							),
						),
			),
		)
}

/** The services the user reached, busiest first; the namespace column only when there are several. */
const servicesGroup = <M>(h: Html.H<M>, profile: UserProfile, isOneNamespace: boolean) =>
	DetailRailGroup(h, "Services touched").children(
		Arr.isReadonlyArrayEmpty(profile.services)
			? [Typography(h, { size: "xs", tone: "subtle" }).children("no service named in this window")]
			: Arr.map(profile.services, (service) =>
					HStack(h, { gap: "2", className: "min-h-8 min-w-0" }).children(
						ServiceLabel(h, {
							serviceName: service.service,
							size: "xs",
							className: "flex-1",
						}),
						isOneNamespace
							? []
							: [
									Typography(h, {
										size: "2xs",
										mono: true,
										tone: "subtle",
										as: "span",
										truncate: true,
										className: "min-w-0 max-w-24",
									}).children(service.namespace),
								],
						Typography(h, {
							size: "2xs",
							tone: "muted",
							numeric: true,
							align: "right",
							className: "w-10 shrink-0",
						}).children(formatNumber(service.signals)),
					),
				),
	)

// --- namespaces ---------------------------------------------------------------------------------

/** The rail's Namespaces group: where this user's activity lives, as shares; a row scopes the page to it. */
const namespacesGroup = <M>(
	h: Html.H<M>,
	namespaces: ReadonlyArray<Readonly<{ name: string; signals: number }>>,
	scope: UserNamespaceScope<M>,
) => {
	const total = Arr.reduce(namespaces, 0, (sum, namespace) => Num.sum(sum, namespace.signals))
	if (namespaces.length === 0)
		return DetailRailGroup(h, "Namespaces").children(
			Typography(h, { size: "xs", tone: "subtle" }).children("No namespace recorded in this window"),
		)
	return DetailRailGroup(h, "Namespaces").children(
		Arr.map(namespaces, (namespace) => {
			const isActive = namespace.name === scope.active
			const share = total === 0 ? 0 : Num.divideUnsafe(namespace.signals, total)
			const row = (className?: string) =>
				VStack(h, { gap: "1", as: "span", className: cn("px-1.5 py-1.5", className) }).children(
					HStack(h, { gap: "2", as: "span" }).children(
						Icon(h, "LayersIcon", { size: 12, className: "shrink-0 text-foreground-subtle" }),
						Typography(h, {
							size: "xs",
							mono: true,
							truncate: true,
							className: "flex-1 text-left",
						}).children(namespace.name),
						Typography(h, { size: "2xs", tone: "muted", numeric: true, as: "span" }).children(
							formatPercent(share),
						),
					),
					Meter(h, { value: share, className: "ml-5" }),
				)
			return scope.isPinned
				? row("-mx-1.5")
				: Pressable(h, {
						isSelected: isActive,
						selectedLane: isActive,
						className: "-mx-1.5 block rounded-sm",
					})
						.on("click", scope.onSelect(isActive ? null : namespace.name))
						.children(row())
		}),
	)
}

/** Above the tab: which namespace the page shows, what that hides, and the way back to all. */
const namespaceScopeBar = <M>(h: Html.H<M>, profile: UserProfile, scope: UserNamespaceScope<M>) => {
	const all = Arr.map(namespacesOf(profile), (namespace) => namespace.name)
	if (scope.active === null) {
		if (all.length < 2) return null
		return HStack(h, {
			gap: "2",
			wrap: true,
			className: "border-b border-border-subtle px-(--page-gutter) py-2.5",
		}).children(
			Icon(h, "LayersIcon", { size: 14, className: "text-foreground-subtle" }),
			Typography(h, { size: "xs", tone: "muted", as: "span" }).children(
				`Across ${all.length} namespaces: ${Arr.join(all, ", ")}`,
			),
		)
	}
	const hidden = Arr.filter(all, (name) => name !== scope.active)
	return HStack(h, {
		gap: "2",
		wrap: true,
		className: "border-b border-border-subtle bg-surface-faint px-(--page-gutter) py-2.5",
	}).children(
		Icon(h, "LayersIcon", { size: 14, className: "text-foreground-subtle" }),
		Typography(h, { size: "xs", as: "span" }).children("Namespace"),
		Typography(h, { size: "xs", mono: true, weight: "medium", as: "span" }).children(scope.active),
		scope.isPinned
			? [
					Badge(h, { variant: "tag" })
						.attr("title", "Pinned for the whole app in the org menu")
						.children("Pinned"),
				]
			: [],
		hidden.length === 0
			? []
			: [
					Typography(h, { size: "xs", tone: "muted", as: "span" }).children(
						`· ${hidden.length} more ${hidden.length === 1 ? "namespace" : "namespaces"} hidden (${Arr.join(hidden, ", ")})`,
					),
				],
		Button(h, { variant: "link", size: "xs", className: "ml-auto h-auto p-0" }, [
			scope.isPinned ? "Clear pin" : "Show all namespaces",
		]).on("click", scope.isPinned ? scope.onClearPin : scope.onSelect(null)),
	)
}

// --- activity -----------------------------------------------------------------------------------

const KIND_ICON = {
	error: "CircleWarningIcon",
	request: "LayersIcon",
	event: "CursorPointerIcon",
	session: "MediaPlayIcon",
	log: "FileIcon",
	mcp: "PlugIcon",
} satisfies { readonly [K in ActivityKind]: IconName }

/** Only the kinds that ask for a look get a colour (errors, replays, MCP); the routine ones stay neutral. */
const KIND_TONE = {
	error: "crit",
	request: "neutral",
	event: "neutral",
	session: "done",
	log: "neutral",
	mcp: "live",
} satisfies { readonly [K in ActivityKind]: Tone }

const KIND_LABEL = {
	error: "Error",
	request: "Request",
	event: "Event",
	session: "Replay",
	log: "Log",
	mcp: "MCP session",
} satisfies { readonly [K in ActivityKind]: string }

const KIND_ACTION = {
	error: "Issue",
	request: "Trace",
	event: "Event",
	session: "Watch replay",
	log: "Trace",
	mcp: "Open session",
} satisfies { readonly [K in ActivityKind]: string }

/** A failing row's tile turns red and a slow request or warning amber; any other keeps its kind's colour. */
const activityTone = (item: ActivityItem): Tone =>
	item.tone === "crit" ? "crit" : item.tone === "warn" ? "warn" : KIND_TONE[item.kind]

const ACTIVITY_ROW_CLASS = "grid grid-cols-[3rem_1.5rem_minmax(0,1fr)_auto] items-center gap-3 px-2.5 py-2"

/** An event property in a detail line (`tool=run_sql`), kept by `split` as its own part. */
const PROPERTY = /([\w.-]+=[^,·]+)/
const PAIR = /^([\w.-]+=)([^,·]+)$/

/** A detail line with its `key=value` properties split, the value in the foreground. */
const activityDetail = <M>(h: Html.H<M>, detail: string) =>
	Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true })
		.attr("title", detail)
		.children(
			Arr.flatMap(Str.split(detail, PROPERTY), (part) => {
				if (part === "") return []
				const pair = PAIR.exec(part)
				return pair === null
					? [part]
					: [
							pair[1] ?? "",
							Typography(h, { size: "2xs", mono: true, tone: "soft", as: "span" }).children(
								pair[2] ?? "",
							),
						]
			}),
		)

/** One timeline row; a row with a page (a replay, an MCP session, a trace) is a link to it. */
const activityRow = <M>(h: Html.H<M>, item: ActivityItem, timeZone: string) =>
	SelectableRow(h, {
		isSelected: false,
		...(item.href !== null && { href: item.href }),
		className:
			item.href === null
				? ACTIVITY_ROW_CLASS
				: `group ${ACTIVITY_ROW_CLASS} hover:bg-surface-faint active:bg-surface-faint`,
	}).children(
		Typography(h, { size: "xs", mono: true, tone: "muted" }).children(
			Timestamp(h, {
				value: item.atMs,
				timeZone,
				label: formatTimeInTimezone(item.atMs, { timeZone, hourCycle: "h23" }),
			}),
		),
		ToneGlyph(h, { iconName: KIND_ICON[item.kind], tone: activityTone(item) }),
		VStack(h, { gap: "1", className: "min-w-0" }).children(
			HStack(h, { gap: "2", className: "min-w-0" }).children(
				Badge(h, {
					variant: "tag",
					className: "shrink-0",
					softTone: KIND_TONE[item.kind],
				}).children(KIND_LABEL[item.kind]),
				Typography(h, { size: "xs", weight: "medium", truncate: true }).children(item.title),
			),
			activityDetail(h, item.detail),
		),
		item.href === null
			? h.span.attr("aria-hidden", "true")
			: HStack(h, {
					gap: "1",
					as: "span",
					className: "text-muted-foreground group-hover:text-primary",
				}).children(
					Typography(h, { size: "xs", as: "span" }).children(KIND_ACTION[item.kind]),
					Icon(h, "ChevronRightIcon", { size: 12 }),
				),
	)

/** One timeline across every signal, newest first, grouped by day. */
const activityBody = <M>(h: Html.H<M>, items: ReadonlyArray<ActivityItem>, clock: Clock) => {
	if (Arr.isReadonlyArrayEmpty(items)) return noRows(h, "No activity from this user in this window")
	const sorted = Arr.sort(
		items,
		Order.flip(Order.mapInput(Order.Number, (item: ActivityItem) => item.atMs)),
	)
	const keyed = Arr.map(sorted, (item) => ({ item, key: dayKey(item.atMs, clock.timeZone) }))
	const days = Arr.groupBy(keyed, (entry) => entry.key)
	const order = Arr.dedupe(Arr.map(keyed, (entry) => entry.key))
	return VStack(h, { gap: "4" }).children(
		Arr.map(order, (key) => {
			const dayItems = Arr.map(days[key] ?? [], (entry) => entry.item)
			const first = dayItems[0]
			return VStack(h, { as: "section" }).children(
				Eyebrow(h, { className: "px-2.5 pb-1" }, [
					first === undefined ? key : dayLabel(first.atMs, clock),
				]),
				DividedList(h, { as: "div" }).children(
					Arr.map(dayItems, (item) => activityRow(h, item, clock.timeZone)),
				),
			)
		}),
	)
}

// --- tables -------------------------------------------------------------------------------------

/** A tab with no rows in the window. */
const noRows = <M>(h: Html.H<M>, text: string) => EmptyMessage(h, { dashed: true }).children(text)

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

/** A rollup-backed tab: no count means the warehouse cannot answer, which is not "no rows". */
export const indexedTabState = (
	count: number | null,
	rows: ReadonlyArray<unknown>,
): "unindexed" | "empty" | "rows" => (count === null ? "unindexed" : rows.length === 0 ? "empty" : "rows")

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
		className: `${className}${options.right === true ? " text-right" : ""}`,
	})
		// A text cell that truncates keeps its whole value on hover; figures never need it.
		.attr("title", options.right === true ? undefined : value)
		.children(value)

const timeCell = <M>(h: Html.H<M>, atMs: number, clock: Clock, className = "w-20 shrink-0") =>
	h.span.class(className).children(
		ListRelativeTime(h, {
			value: atMs,
			nowMs: clock.nowMs,
			timeZone: clock.timeZone,
			className: typographyClass({ size: "xs", tone: "muted" }),
		}),
	)

/**
 * The tab's rows, then a footer when the list stops short of the badge's window total, so a
 * "150" badge over a 100-row table says it is showing the latest 100.
 */
export const CappedList = <M>(
	h: Html.H<M>,
	table: View.Content<M>,
	shown: number,
	total: number,
	noun: string,
) =>
	shown >= total
		? table
		: VStack(h, { gap: "0", className: "min-w-0" }).children(
				table,
				ToolTableFooter(h, `${formatNumber(shown)} of ${countLabel(total, noun)}`, "· newest first"),
			)

const sessionsBody = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	CappedList(h, sessionsTable(h, detail, clock), detail.sessions.length, detail.profile.sessions, "session")

const eventsBody = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	CappedList(h, eventsTable(h, detail, clock), detail.events.length, detail.profile.events, "event")

const sessionsTable = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	Arr.isReadonlyArrayEmpty(detail.sessions)
		? noRows(h, "No recorded sessions from this user in this window")
		: ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Started", width: "w-20 shrink-0" }),
					Th(h, { label: "Duration", width: "w-16 shrink-0", align: "right" }),
					Th(h, { label: "Pages", width: "w-12 shrink-0", align: "right" }),
					Th(h, { label: "Errors", width: "w-12 shrink-0", align: "right" }),
					Th(h, { label: "Entry → exit", width: `${columnClass({ min: "0" })} pl-4` }),
					Th(h, { label: "Device", width: "w-32 shrink-0" }),
					h.span.class("w-16 shrink-0").attr("aria-hidden", "true"),
				),
				ToolTableBody(h).children(
					Arr.map(detail.sessions, (session) =>
						ToolTableRow(h, {
							href: hrefOf(AppRoute.Replay({ sessionId: session.sessionId, search: {} })),
						}).children(
							timeCell(h, session.startedMs, clock),
							cellText(h, formatDuration(session.durationMs), "w-16 shrink-0", {
								right: true,
								mono: false,
							}),
							cellText(h, String(session.pages), "w-12 shrink-0", {
								right: true,
								mono: false,
							}),
							cellText(h, String(session.errors), "w-12 shrink-0", {
								right: true,
								mono: false,
								tone: session.errors > 0 ? "error" : "muted",
							}),
							cellText(
								h,
								session.exit === null ? session.entry : `${session.entry} → ${session.exit}`,
								"w-0 flex-1 pl-4",
								{ tone: "soft" },
							),
							cellText(h, session.device, "w-32 shrink-0", { tone: "muted", mono: false }),
							HStack(h, {
								gap: "1.5",
								justify: "end",
								as: "span",
								className: "w-16 shrink-0",
							}).children(
								Icon(h, "MediaPlayIcon", { size: 12, className: "text-primary" }),
								Typography(h, { size: "xs", tone: "primary", as: "span" }).children("Watch"),
							),
						),
					),
				),
			)

/** The Service lane: wide enough for most names, and the full name on hover for longer ones. */
const SERVICE_LANE = columnClass({ width: "44", shrink: false })

const serviceCell = <M>(h: Html.H<M>, service: string) =>
	ServiceLabel(h, { serviceName: service, size: "xs", className: SERVICE_LANE })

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
const errorsBody = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) => {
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
						issue.href === null ? { className: "h-12" } : { href: issue.href, className: "h-12" },
					).children(
						VStack(h, { gap: "0", className: "w-0 min-w-0 flex-1" }).children(
							Typography(h, { size: "xs", mono: true, tone: "error", truncate: true }).children(
								issue.type,
							),
							Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(
								issue.message,
							),
						),
						serviceCell(h, issue.service),
						cellText(h, formatNumber(issue.hits), "w-16 shrink-0", {
							right: true,
							mono: false,
						}),
						timeCell(h, issue.lastSeenMs, clock, "w-20 shrink-0 pl-2"),
						h.span.class("w-28 shrink-0").children(issueStatus(h, issue.status)),
					),
				),
			),
		),
	)
}

/** A request this slow reads as a warning. */
const SLOW_MS = 2000

const latencyCell = <M>(h: Html.H<M>, ms: number, className = "w-20 shrink-0") =>
	cellText(h, formatLatency(ms), className, {
		right: true,
		mono: false,
		tone: ms >= SLOW_MS ? "warning" : "foreground",
	})

/** Operations the API lists at most (`USER_OPERATIONS_LIMIT`); a full list says it is the top ones. */
const OPERATIONS_CAP = 50

/** Set off from the latency columns beside it, so "P95" and "Last seen" don't read as one. */
const LAST_SEEN_LANE = "w-24 shrink-0 pl-4"

/** What the user calls, busiest first: requests, failures and latency per operation. */
const operationsTable = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	ToolTable(h).children(
		ToolTableHead(h).children(
			Th(h, { label: "Operation", width: columnClass({ min: "0" }) }),
			Th(h, { label: "Requests", width: "w-20 shrink-0", align: "right" }),
			Th(h, { label: "Failed", width: "w-20 shrink-0", align: "right" }),
			Th(h, { label: "P50", width: "w-20 shrink-0", align: "right" }),
			Th(h, { label: "P95", width: "w-20 shrink-0", align: "right" }),
			Th(h, { label: "Last seen", width: LAST_SEEN_LANE }),
		),
		ToolTableBody(h).children(
			Arr.map(detail.operations, (operation) =>
				ToolTableRow(h, { href: operation.href, className: "h-12" }).children(
					VStack(h, { gap: "0.5", className: "w-0 min-w-0 flex-1" }).children(
						Typography(h, { size: "xs", mono: true, truncate: true }).children(operation.name),
						ServiceLabel(h, { serviceName: operation.service, size: "2xs", tone: "muted" }),
					),
					cellText(h, formatNumber(operation.requests), "w-20 shrink-0", {
						right: true,
						mono: false,
					}),
					cellText(
						h,
						operation.errors === 0
							? EMPTY_VALUE
							: formatPercent(Num.divideUnsafe(operation.errors, operation.requests), {
									floor: 0.001,
								}),
						"w-20 shrink-0",
						{ right: true, mono: false, tone: operation.errors === 0 ? "muted" : "error" },
					),
					latencyCell(h, operation.p50Ms),
					latencyCell(h, operation.p95Ms),
					timeCell(h, operation.lastSeenMs, clock, LAST_SEEN_LANE),
				),
			),
		),
	)

/** The latest requests, repeats folded into one row that opens the run's slowest. */
const recentRequestsTable = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	ToolTable(h).children(
		ToolTableHead(h).children(
			Th(h, { label: "Time", width: "w-20 shrink-0" }),
			Th(h, { label: "Request", width: columnClass({ min: "0" }) }),
			Th(h, { label: "Service", width: SERVICE_LANE }),
			Th(h, { label: "Duration", width: "w-20 shrink-0", align: "right" }),
			Th(h, { label: "Status", width: "w-16 shrink-0", align: "right" }),
		),
		ToolTableBody(h).children(
			Arr.map(foldRepeats(detail.traces), (run) =>
				ToolTableRow(h, { href: run.slowest.href }).children(
					timeCell(h, run.newest.atMs, clock),
					HStack(h, { gap: "2", as: "span", className: "w-0 min-w-0 flex-1" }).children(
						Typography(h, { size: "xs", mono: true, truncate: true, as: "span" }).children(
							run.newest.rootSpan,
						),
						run.count === 1
							? []
							: [
									Badge(h, {
										variant: "muted",
										size: "sm",
										mono: true,
										className: "shrink-0",
									}).children(`×${formatNumber(run.count)}`),
								],
					),
					serviceCell(h, run.newest.service),
					latencyCell(h, run.slowest.durationMs),
					cellText(h, run.newest.status, "w-16 shrink-0", {
						right: true,
						mono: false,
						tone: run.newest.isError ? "error" : "muted",
					}),
				),
			),
		),
	)

/** The user's requests: a per-operation summary over the window, then the latest ones. */
const tracesBody = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	indexedTabState(detail.profile.requests, detail.traces) === "unindexed"
		? unavailableTab(h, "LayersIcon", "Requests are not indexed per user here", UNINDEXED_DESCRIPTION)
		: Arr.isReadonlyArrayEmpty(detail.traces)
			? noRows(h, "No requests from this user in this window")
			: VStack(h, { gap: "8", className: "min-w-0" }).children(
					Arr.isReadonlyArrayEmpty(detail.operations)
						? []
						: [
								requestSection(
									h,
									"Operations",
									formatNumber(detail.operations.length),
									detail.operations.length >= OPERATIONS_CAP
										? `Top ${OPERATIONS_CAP}, busiest first`
										: "Busiest first",
									operationsTable(h, detail, clock),
								),
							],
					requestSection(
						h,
						"Recent requests",
						formatNumber(detail.traces.length),
						"Newest first, repeats folded",
						CappedList(
							h,
							recentRequestsTable(h, detail, clock),
							detail.traces.length,
							detail.profile.requests ?? detail.traces.length,
							"request",
						),
					),
				)

/** One block of the Traces tab: its titled, counted heading over its table. */
const requestSection = <M>(h: Html.H<M>, title: string, count: string, hint: string, body: View.Content<M>) =>
	VStack(h, { gap: "3", className: "min-w-0" }).children(
		SectionHeading(h, { as: "h3", title, count, hint }),
		body,
	)

/** The user's log lines; one inside a trace opens it. */
const logsBody = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	indexedTabState(detail.profile.logs, detail.logs) === "unindexed"
		? unavailableTab(h, "FileIcon", "Logs are not indexed per user here", UNINDEXED_DESCRIPTION)
		: Arr.isReadonlyArrayEmpty(detail.logs)
			? noRows(h, "No logs from this user in this window")
			: CappedList(
					h,
					logsTable(h, detail, clock),
					detail.logs.length,
					detail.profile.logs ?? detail.logs.length,
					"log",
				)

const logsTable = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	ToolTable(h).children(
		ToolTableHead(h).children(
			Th(h, { label: "Time", width: "w-20 shrink-0" }),
			Th(h, { label: "Level", width: "w-16 shrink-0" }),
			Th(h, { label: "Service", width: SERVICE_LANE }),
			Th(h, { label: "Message", width: columnClass({ min: "0" }) }),
		),
		ToolTableBody(h).children(
			Arr.map(detail.logs, (log) =>
				ToolTableRow(h, log.href === null ? {} : { href: log.href }).children(
					timeCell(h, log.atMs, clock),
					h.span.class("w-16 shrink-0").children(SeverityBadge(h, { severity: log.severity })),
					serviceCell(h, log.service),
					cellText(h, log.body, "w-0 flex-1"),
				),
			),
		),
	)

const eventsTable = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	Arr.isReadonlyArrayEmpty(detail.events)
		? noRows(h, "No product events from this user in this window")
		: ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Time", width: "w-20 shrink-0" }),
					Th(h, { label: "Event", width: "w-44 shrink-0" }),
					Th(h, { label: "Source", width: "w-20 shrink-0" }),
					Th(h, { label: "Page / properties", width: columnClass({ min: "0" }) }),
				),
				ToolTableBody(h).children(
					Arr.map(detail.events, (event) =>
						ToolTableRow(h, {}).children(
							timeCell(h, event.atMs, clock),
							cellText(h, event.name, "w-44 shrink-0"),
							h.span
								.class("w-20 shrink-0")
								.children(Badge(h, { variant: "tag" }).children(event.source)),
							cellText(h, event.detail, "w-0 flex-1", { tone: "muted" }),
						),
					),
				),
			)

/** The user's MCP sessions on every MCP server; each row opens that server's session page. */
const mcpBody = <M>(h: Html.H<M>, detail: UserDetail, clock: Clock) =>
	Arr.isReadonlyArrayEmpty(detail.mcpSessions)
		? noRows(h, "No MCP sessions from this user in this window")
		: ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Started", width: "w-20 shrink-0" }),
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
								cellText(h, formatNumber(session.calls), "w-12 shrink-0", {
									right: true,
									mono: false,
								}),
								cellText(h, formatNumber(session.errors), "w-12 shrink-0", {
									right: true,
									mono: false,
									tone: session.errors > 0 ? "error" : "muted",
								}),
								cellText(h, formatNumber(session.tools), "w-12 shrink-0", {
									right: true,
									mono: false,
									tone: "muted",
								}),
								cellText(
									h,
									formatLatency(Num.subtract(session.lastSeenMs, session.firstSeenMs)),
									"w-16 shrink-0",
									{
										right: true,
										mono: false,
										tone: "muted",
									},
								),
							),
					),
				),
			)

const tabBody = <M>(h: Html.H<M>, detail: UserDetail, tab: UserTab, clock: Clock) => {
	switch (tab) {
		case "activity":
			return activityBody(h, detail.activity, clock)
		case "sessions":
			return sessionsBody(h, detail, clock)
		case "errors":
			return errorsBody(h, detail, clock)
		case "traces":
			return tracesBody(h, detail, clock)
		case "logs":
			return logsBody(h, detail, clock)
		case "events":
			return eventsBody(h, detail, clock)
		case "mcp":
			return mcpBody(h, detail, clock)
	}
}

/** The page body below the tabs: the stats strip, then the picked tab. */
export const UserDetailBody = <M>(h: Html.H<M>, detail: UserDetail, options: UserDetailOptions<M>) => {
	const clock = { nowMs: options.nowMs, timeZone: options.timeZone }
	const content = options.tabContent ?? tabBody(h, detail, options.tab, clock)
	const calendar = options.tab === "activity" ? options.calendar : undefined
	return VStack(h, { shrink: true, className: "@container/panel" }).children(
		userStats(h, detail.profile),
		namespaceScopeBar(h, detail.profile, options.namespace),
		h.div
			.class("min-w-0 px-(--page-gutter) py-5")
			.children(
				calendar === undefined
					? content
					: VStack(h, { gap: "6" }).children(
							ActivityCalendar(h, { ...calendar, nowMs: clock.nowMs }),
							content,
						),
			),
	)
}
