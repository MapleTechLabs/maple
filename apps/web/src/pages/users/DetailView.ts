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
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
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
import { Number as Num, Array as Arr, Order, String as Str, Option } from "effect"
import { dayKey, dayLabel } from "../../kit/day-label"
import { DetailTitle } from "../../kit/DetailHeader"
import { type LinkTab, LinkTabStrip } from "../../kit/LinkTabStrip"
import { ListRelativeTime, RelativeTime } from "../../kit/RelativeTime"
import { StatRail, StatRailItem } from "../../kit/StatRail"
import { countryLabel } from "../analytics/model/labels"
import { ActivityCalendar, type ActivityCalendarOptions } from "./ActivityCalendar"
import type { ActivityItem, ActivityKind, UserDetail, UserProfile, UserTab } from "./data"
import { isMcpListCut, namespacesOf, perUserText, USER_TABS, userLabel } from "./data"
import {
	type Clock,
	errorsBody,
	eventsBody,
	logsBody,
	mcpBody,
	noRows,
	type Paging,
	sessionsBody,
	tracesBody,
} from "./DetailTables"
import { type Device, deviceMarks, deviceName } from "./DeviceMarks"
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
	/** The open tab's list past the rows on screen. */
	paging?: Paging<M> | undefined
	/** The Activity tab's calendar over the last year; none draws no card. */
	calendar?: Omit<ActivityCalendarOptions<M>, "nowMs"> | undefined
}>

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
					RelativeTime(h, {
						prefix: "Seen",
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
				count: Option.getOrUndefined(
					Option.map(
						Option.fromUndefinedOr(count),
						(n) => `${formatNumber(n)}${tab === "mcp" && isMcpListCut(detail) ? "+" : ""}`,
					),
				),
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

/** Ids a tooltip lists; past them it says how many more there are. */
const LISTED_IDS = 12

const visitorIdsText = (ids: ReadonlyArray<string>): string =>
	Arr.join(
		[
			...Arr.take(ids, LISTED_IDS),
			...(ids.length > LISTED_IDS ? [`and ${Num.subtract(ids.length, LISTED_IDS)} more`] : []),
		],
		"\n",
	)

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

/**
 * One pill for the browser and the OS it ran on, since they describe one device; named on hover
 * and on focus. A device with only one half known draws that half alone.
 */
const deviceBadge = <M>(h: Html.H<M>, device: Device) => {
	const name = deviceName(device)
	return Badge(h, { variant: "outline", size: "lg", pill: true, className: "cursor-default gap-2" })
		.attrs({ "aria-label": name, role: "img", tabindex: "0" })
		.attrs(tooltipTrigger(name))
		.children(deviceMarks(h, device))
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
							}).children(
								railNumber(h, `${profile.visitorIds.length} before sign-in`).attrs(
									tooltipTrigger(visitorIdsText(profile.visitorIds), {
										title: "Anonymous ids linked at sign-in",
									}),
								),
							),
						],
				profile.location === null
					? []
					: [
							DetailRailRow(h, { icon: "GlobeIcon", label: "Location" }).children(
								Typography(h, {
									size: "xs",
									tone: "soft",
									truncate: true,
									as: "span",
								}).children(countryLabel(profile.location)),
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
						.attr("title", "Pinned for the whole app in the organization menu")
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
	event: "Trace",
	session: "Watch replay",
	log: "Trace",
	mcp: "Open session",
} satisfies { readonly [K in ActivityKind]: string }

/** A failing row's tile turns red and a slow request or warning amber; any other keeps its kind's colour. */
const activityTone = (item: ActivityItem): Tone =>
	item.tone === "crit" ? "crit" : item.tone === "warn" ? "warn" : KIND_TONE[item.kind]

const ACTIVITY_ROW_CLASS = "grid grid-cols-[3rem_1.5rem_minmax(0,1fr)_auto] items-center gap-3 px-3 py-2"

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
					// An event opens its replay when it has one, else its trace.
					Typography(h, { size: "xs", as: "span" }).children(
						item.opensReplay === true ? KIND_ACTION.session : KIND_ACTION[item.kind],
					),
					Icon(h, "ChevronRightIcon", { size: 12 }),
				),
	)

/** One timeline across every signal, newest first, grouped by day. */
const activityBody = <M>(
	h: Html.H<M>,
	items: ReadonlyArray<ActivityItem>,
	clock: Clock,
	paging: Paging<M> | undefined,
) => {
	if (Arr.isReadonlyArrayEmpty(items))
		// A read that stopped early can find nothing yet and still have older hours to look in.
		return paging?.hasMore === true
			? VStack(h, { gap: "4" }).children(
					noRows(h, "Nothing notable in the latest hours. Load more to look further back."),
					ListFooter(h, paging),
				)
			: noRows(h, "No activity from this user in this window")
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
				Eyebrow(h, { className: "px-3 pb-1" }, [
					first === undefined ? key : dayLabel(first.atMs, clock),
				]),
				DividedList(h, { as: "div" }).children(
					Arr.map(dayItems, (item) => activityRow(h, item, clock.timeZone)),
				),
			)
		}),
		ListFooter(h, { shown: items.length, noun: "entries", singular: "entry", ...paging }),
	)
}

const tabBody = <M>(
	h: Html.H<M>,
	detail: UserDetail,
	tab: UserTab,
	clock: Clock,
	paging: Paging<M> | undefined,
) => {
	switch (tab) {
		case "activity":
			return activityBody(h, detail.activity, clock, paging)
		case "sessions":
			return sessionsBody(h, detail, clock, paging)
		case "errors":
			return errorsBody(h, detail, clock)
		case "traces":
			return tracesBody(h, detail, clock, paging)
		case "logs":
			return logsBody(h, detail, clock, paging)
		case "events":
			return eventsBody(h, detail, clock, paging)
		case "mcp":
			return mcpBody(h, detail, clock)
	}
}

/** The page body below the tabs: the stats strip, then the picked tab. */
export const UserDetailBody = <M>(h: Html.H<M>, detail: UserDetail, options: UserDetailOptions<M>) => {
	const clock = { nowMs: options.nowMs, timeZone: options.timeZone }
	const content = options.tabContent ?? tabBody(h, detail, options.tab, clock, options.paging)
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
