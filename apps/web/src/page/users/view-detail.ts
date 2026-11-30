import { dayKey, dayLabel } from "../kit/day-label"
import {
	countLabel,
	EMPTY_VALUE,
	formatDuration,
	formatLatency,
	formatNumber,
	formatPercent,
} from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { errorRateLevel } from "@maple/ui/lib/error-rate"
import { TONE_SOFT, type Tone } from "@maple/ui/lib/tone"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { skeletonLine } from "@maple/views/ui/skeleton"
import { errorState } from "@maple/views/ui/error-state"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { columnClass } from "@maple/views/ui/column"
import { dividedList } from "@maple/views/ui/rule"
import { detailRailGroup, detailRailRow, detailRailStats } from "@maple/views/ui/detail-rail"
import { badge, separator } from "@maple/views/ui/display"
import {
	empty,
	emptyDescription,
	emptyHeader,
	emptyMedia,
	emptyMessage,
	emptyTitle,
} from "@maple/views/ui/empty"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon, type IconName } from "@maple/views/ui/icon"
import { tooltipTrigger } from "@maple/views/ui/tooltip-host"
import { browserIconFor, osIconFor } from "../replays/kit/sessions-parts"
import { severityBadge } from "@maple/views/ui/logs/severity-badge"
import { meter } from "@maple/views/ui/meter"
import { pageDescription, pageTitle } from "@maple/views/ui/page-layout"
import { pressable } from "@maple/views/ui/pressable"
import { selectableRow } from "@maple/views/ui/selectable-row"
import { hstack, vstack } from "@maple/views/ui/stack"
import { statusDot } from "@maple/views/ui/status-dot"
import { textLink } from "@maple/views/ui/text-link"
import { toneGlyph } from "@maple/views/ui/tone-glyph"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { serviceLabel } from "@maple/views/ui/service-label"
import { Array as Arr, Order, String as Str } from "effect"
import {
	th,
	toolTable,
	toolTableBody,
	toolTableFooter,
	toolTableHead,
	toolTableRow,
} from "../kit/tools/table"
import { AppRoute, hrefOf } from "../../route"
import { listRelativeTime } from "../kit/relative-time"
import { clientIcon, kindTag } from "../mcp/view-kit"
import { statRail, statRailItem } from "../kit/stat-rail"
import { type LinkTab, linkTabStrip } from "../kit/underline-tabs"
import type { ActivityItem, ActivityKind, UserDetail, UserProfile, UserTab } from "./data"
import { foldRepeats, namespacesOf, perUserText, USER_TABS, userLabel } from "./data"
import { WORKFLOW_LABEL, workflowRingIcon } from "../kit/issue-workflow"
import { userAvatar } from "./view-kit"
import { sectionHeading } from "../kit/section-heading"
import { activityCalendar, type ActivityCalendarOptions } from "./activity-calendar"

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
	tabContent?: Html | undefined
	/** The Activity tab's calendar over the last year; none draws no card. */
	calendar?: Omit<ActivityCalendarOptions<M>, "nowMs"> | undefined
}>

type Clock = Readonly<{ nowMs: number; timeZone: string }>

const timeFormat = (timeZone: string, options: Intl.DateTimeFormatOptions) =>
	new Intl.DateTimeFormat("en-GB", { timeZone, ...options })

const clockOf = (atMs: number, timeZone: string): string =>
	timeFormat(timeZone, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(atMs)

// --- header -------------------------------------------------------------------------------------

/** The page title block: avatar, name, then the ids and when they were last active. */
export const userTitle = <M>(h: HtmlBuilder<M>, profile: UserProfile, clock: Clock): Html =>
	hstack(h, { gap: "3", align: "start" }, [
		userAvatar(h, profile, "lg"),
		vstack(h, { gap: "1", className: "min-w-0" }, [
			pageTitle(h, { title: userLabel(profile), leading: "row" }, [userLabel(profile)]),
			pageDescription(
				h,
				[
					hstack(h, { gap: "4", wrap: true, as: "span", className: "gap-y-1" }, [
						...(profile.email === null || profile.email === userLabel(profile)
							? []
							: [titleFact(h, "EnvelopeIcon", [profile.email], "Email")]),
						titleFact(
							h,
							"IdBadgeIcon",
							[typography(h, { mono: true, tone: "soft", as: "span" }, [profile.userId])],
							"user.id",
						),
						...(profile.groupId === null
							? []
							: [
									titleFact(
										h,
										"UsersIcon",
										[
											profile.groupName === null
												? typography(h, { mono: true, as: "span" }, [profile.groupId])
												: profile.groupName,
										],
										`group ${profile.groupId}`,
									),
								]),
						hstack(h, { gap: "1.5", as: "span" }, [
							statusDot(h, { tone: "ok" }),
							"Seen",
							listRelativeTime(h, {
								value: profile.lastSeenMs,
								nowMs: clock.nowMs,
								timeZone: clock.timeZone,
								className: "text-foreground-soft",
							}),
						]),
					]),
				],
				"text-sm",
			),
		]),
	])

/** One fact under the user's name, led by its glyph; `title` names it on hover. */
const titleFact = <M>(
	h: HtmlBuilder<M>,
	iconName: IconName,
	content: ReadonlyArray<Html | string>,
	title: string,
): Html =>
	hstack(h, { gap: "1.5", as: "span", className: "min-w-0", attributes: [h.Title(title)] }, [
		icon(h, iconName, { size: 14, className: "shrink-0 text-foreground-subtle" }),
		...content,
	])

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
export const userTabs = <M>(h: HtmlBuilder<M>, detail: UserDetail, options: UserDetailOptions<M>): Html =>
	linkTabStrip(
		h,
		"User sections",
		Arr.map(USER_TABS, (tab): LinkTab<M> => {
			const count = tabCount(tab, detail)
			return {
				key: tab,
				href: options.hrefOf(tab),
				label: TAB_LABEL[tab],
				icon: TAB_ICON[tab],
				count: count === undefined ? undefined : formatNumber(count),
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
const errorsStat = <M>(h: HtmlBuilder<M>, profile: UserProfile): Html => {
	const hits = profile.issueHits ?? profile.errors
	return statRailItem(h, {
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

const userStats = <M>(h: HtmlBuilder<M>, profile: UserProfile): Html =>
	statRail(h, { columns: 5, isFlush: true, isOnPageGutter: true }, [
		statRailItem(h, {
			eyebrow: "Sessions",
			value: formatNumber(profile.sessions),
			subline:
				profile.sessions === 0
					? "no recorded sessions"
					: `${formatDuration(profile.recordedMs)} recorded`,
			compact: true,
		}),
		errorsStat(h, profile),
		statRailItem(h, {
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
			? statRailItem(h, {
					eyebrow: "MCP calls",
					value: formatNumber(profile.mcpCalls),
					subline: profile.mcpCalls === 0 ? "no MCP tool calls" : "tool calls on MCP servers",
					compact: true,
				})
			: statRailItem(h, {
					eyebrow: "P95 latency",
					value: formatLatency(profile.p95Ms),
					// The p95 spans every entry request, so the subline names that scope, not a route.
					subline: "over every request",
					compact: true,
				}),
		statRailItem(h, {
			eyebrow: "Events",
			value: formatNumber(profile.events),
			subline: `${formatNumber(profile.distinctEvents)} distinct`,
			compact: true,
		}),
	])

// --- rail ---------------------------------------------------------------------------------------

/** A value in a rail row; the whole of it on hover, since long ids truncate. */
const railValue = <M>(h: HtmlBuilder<M>, value: string, mono = true): Html =>
	typography(
		h,
		{ size: "xs", mono, tone: "soft", truncate: true, as: "span", attributes: [h.Title(value)] },
		[value],
	)

/** A count or share in the rail: the UI face with tabular figures. */
const railNumber = <M>(h: HtmlBuilder<M>, value: string): Html =>
	typography(h, { size: "xs", numeric: true, tone: "soft", as: "span" }, [value])

/** The user's group over the window: its users' totals, still loading, failed, or not read. */
export type UserGroupStats<M = never> =
	| Readonly<{ users: number; activeToday: number; withErrors: number; sessions: number; requests: number }>
	| "loading"
	| Readonly<{ failure: LoadFailure; onRetry?: M }>
	| null

const shareOf = (count: number, of: number): string | undefined =>
	count === 0 ? undefined : `${formatPercent(count / Math.max(1, of))} of group`

/** The group's name, a link to its users, over its id when the name stands in for it. */
const groupHeading = <M>(
	h: HtmlBuilder<M>,
	groupId: string,
	groupName: string | null,
	groupHref: string | null,
): Html => {
	const label = groupName ?? groupId
	const isMono = groupName === null
	return vstack(h, { gap: "0.5", className: "min-w-0" }, [
		typography(h, { size: "sm", weight: "medium", mono: isMono, truncate: true }, [
			groupHref === null
				? label
				: textLink(
						h,
						{ href: groupHref, tone: "inherit", attributes: [h.Title(`Users in ${label}`)] },
						[label],
					),
		]),
		...(groupName === null
			? []
			: [
					typography(
						h,
						{
							size: "2xs",
							mono: true,
							tone: "muted",
							truncate: true,
							attributes: [h.Title(groupId)],
						},
						[groupId],
					),
				]),
	])
}

/** The group's own numbers, so one user reads against the rest of their company. */
const groupFigures = <M>(
	h: HtmlBuilder<M>,
	label: string,
	stats: UserGroupStats<M>,
	groupHref: string | null,
	/** The group read covers what the page shows: no namespace picked here, or only the org pin. */
	isPageScope: boolean,
): ReadonlyArray<Html> => {
	if (stats === null) return []
	if (stats === "loading") return [skeletonLine(h, { width: "44" })]
	if ("failure" in stats)
		return [
			errorState(h, {
				failure: stats.failure,
				title: "Couldn't load the group's numbers",
				variant: "quiet",
				onRetry: stats.onRetry,
			}),
		]
	// The user is the group's only active one here: its numbers would only repeat theirs.
	if (stats.users <= 1 && isPageScope)
		return [
			typography(h, { size: "xs", tone: "muted" }, [
				"No one else in this group was active in this window",
			]),
		]
	return [
		detailRailStats(h, [
			{ label: "Users", value: formatNumber(stats.users) },
			{
				label: "Active 24h",
				value: formatNumber(stats.activeToday),
				detail: shareOf(stats.activeToday, stats.users),
			},
			{
				label: "Hit an error",
				value: formatNumber(stats.withErrors),
				detail: shareOf(stats.withErrors, stats.users),
				...(stats.withErrors > 0 && { tone: "error" as const }),
			},
			{ label: "Sessions per user", value: perUserText(stats.sessions / stats.users) },
		]),
		...(groupHref === null
			? []
			: [
					typography(h, { size: "xs", truncate: true }, [
						textLink(h, { href: groupHref, tone: "muted" }, [
							`See ${stats.users === 1 ? "the 1 user" : `all ${countLabel(stats.users, "user")}`} in ${label}`,
							icon(h, "ArrowRightIcon", { size: 12 }),
						]),
					]),
				]),
	]
}

/** The user's group: who it is, then its numbers. Nothing for a user in no group. */
const groupSection = <M>(
	h: HtmlBuilder<M>,
	profile: UserProfile,
	stats: UserGroupStats<M>,
	groupHref: string | null,
	isPageScope: boolean,
): ReadonlyArray<Html> =>
	profile.groupId === null
		? []
		: [
				detailRailGroup(h, "Group", [
					vstack(h, { gap: "2.5" }, [
						groupHeading(h, profile.groupId, profile.groupName, groupHref),
						...groupFigures(
							h,
							profile.groupName ?? profile.groupId,
							stats,
							groupHref,
							isPageScope,
						),
					]),
				]),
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
	h: HtmlBuilder<M>,
	mark: IconName | undefined,
	name: string,
	isNamedWithoutVersion: boolean,
): Html => {
	if (mark === undefined)
		return typography(h, { size: "xs", tone: "soft", truncate: true, as: "span" }, [name])
	const version = VERSION.exec(name)?.[1]
	const detail = version ?? (isNamedWithoutVersion ? name : undefined)
	return hstack(h, { gap: "1", as: "span", inline: true }, [
		icon(h, mark, { className: "size-3.5", attributes: [h.AriaHidden(true)] }),
		...(detail === undefined
			? []
			: [typography(h, { size: "2xs", tone: "muted", numeric: true, as: "span" }, [detail])]),
	])
}

/**
 * One pill for the browser and the OS it ran on, since they describe one device; named on hover
 * and on focus. A device with only one half known draws that half alone.
 */
const deviceBadge = <M>(h: HtmlBuilder<M>, device: Readonly<{ browser: string; os: string }>): Html => {
	const browser =
		device.browser === "" ? [] : [platformMark(h, browserIconOf(device.browser), device.browser, false)]
	const os = device.os === "" ? [] : [platformMark(h, osIconFor(device.os), device.os, true)]
	const name = Arr.join(
		Arr.filter([device.browser, device.os], (part) => part !== ""),
		" on ",
	)
	return badge(
		h,
		{
			variant: "outline",
			size: "lg",
			pill: true,
			className: "cursor-default gap-2",
			attributes: [h.AriaLabel(name), h.Role("img"), h.Tabindex(0), ...tooltipTrigger(h, name)],
		},
		Arr.isReadonlyArrayEmpty(browser) || Arr.isReadonlyArrayEmpty(os)
			? [...browser, ...os]
			: [...browser, separator(h, "vertical", "h-3"), ...os],
	)
}

/** The right rail: identity, the user's group, where their activity lives, traits and devices. */
export const userRail = <M>(
	h: HtmlBuilder<M>,
	profile: UserProfile,
	clock: Clock,
	scope: UserNamespaceScope<M>,
	/** The directory filtered to the user's group; `null` draws the group as plain text. */
	groupHref: string | null = null,
	groupStats: UserGroupStats<M> = null,
): Html => {
	const namespaces = namespacesOf(profile)
	// One namespace is a fact about the user only when every service is in it; an unnamespaced
	// service alongside keeps the picker, which narrows the page to the named one.
	const [onlyNamespace] =
		namespaces.length === 1 &&
		Arr.every(profile.services, (service) => service.namespace === namespaces[0]?.name)
			? namespaces
			: []
	return h.aside(
		[h.AriaLabel("User details"), h.Class("flex flex-col")],
		[
			detailRailGroup(h, "Identity", [
				detailRailRow(h, { icon: "IdBadgeIcon", label: "user.id" }, [railValue(h, profile.userId)]),
				...(profile.email === null
					? []
					: [
							detailRailRow(h, { icon: "EnvelopeIcon", label: "Email" }, [
								railValue(h, profile.email, false),
							]),
						]),
				...(onlyNamespace === undefined
					? []
					: [
							detailRailRow(h, { icon: "LayersIcon", label: "Namespace" }, [
								railValue(h, onlyNamespace.name),
							]),
						]),
				detailRailRow(h, { icon: "CalendarIcon", label: "First seen" }, [
					listRelativeTime(h, {
						value: profile.firstSeenMs,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						className: "text-xs text-foreground-soft",
					}),
				]),
				...(profile.visitorIds.length === 0
					? []
					: [
							detailRailRow(
								h,
								{
									icon: "FingerprintIcon",
									label: "Visitor ids",
									title: "Anonymous visitor ids identify() linked to this user at sign-in",
								},
								[railNumber(h, `${profile.visitorIds.length} before sign-in`)],
							),
						]),
				...(profile.location === null
					? []
					: [
							detailRailRow(h, { icon: "GlobeIcon", label: "Location" }, [
								railValue(h, profile.location, false),
							]),
						]),
			]),
			...groupSection(h, profile, groupStats, groupHref, scope.active === null || scope.isPinned),
			...(onlyNamespace === undefined ? [namespacesGroup(h, namespaces, scope)] : []),
			servicesGroup(h, profile, onlyNamespace !== undefined),
			detailRailGroup(
				h,
				"Traits",
				Arr.isReadonlyArrayEmpty(profile.traits)
					? [typography(h, { size: "xs", tone: "subtle" }, ["No traits recorded for this user"])]
					: Arr.map(profile.traits, ([key, value]) =>
							// A trait key is the user's own name for it: the label sizes to it, the value truncates.
							detailRailRow(
								h,
								{ icon: "TagIcon", label: key, labelWidth: "minmax(88px, max-content)" },
								[railValue(h, value)],
							),
						),
			),
			detailRailGroup(
				h,
				"Devices",
				Arr.isReadonlyArrayEmpty(profile.devices)
					? [typography(h, { size: "xs", tone: "subtle" }, ["no recorded sessions"])]
					: Arr.map(profile.devices, (device) =>
							hstack(h, { gap: "2", className: "min-h-8 min-w-0" }, [
								hstack(h, { as: "span", className: "min-w-0 flex-1" }, [
									deviceBadge(h, device),
								]),
								railNumber(h, countLabel(device.sessions, "session")),
							]),
						),
			),
		],
	)
}

/** The services the user reached, busiest first; the namespace column only when there are several. */
const servicesGroup = <M>(h: HtmlBuilder<M>, profile: UserProfile, isOneNamespace: boolean): Html =>
	detailRailGroup(
		h,
		"Services touched",
		Arr.isReadonlyArrayEmpty(profile.services)
			? [typography(h, { size: "xs", tone: "subtle" }, ["no service named in this window"])]
			: Arr.map(profile.services, (service) =>
					hstack(h, { gap: "2", className: "min-h-8 min-w-0" }, [
						serviceLabel(h, {
							serviceName: service.service,
							size: "xs",
							className: "flex-1",
						}),
						...(isOneNamespace
							? []
							: [
									typography(
										h,
										{
											size: "2xs",
											mono: true,
											tone: "subtle",
											as: "span",
											truncate: true,
											className: "min-w-0 max-w-24",
										},
										[service.namespace],
									),
								]),
						typography(
							h,
							{
								size: "2xs",
								mono: true,
								tone: "muted",
								numeric: true,
								align: "right",
								className: "w-10 shrink-0",
							},
							[formatNumber(service.signals)],
						),
					]),
				),
	)

// --- namespaces ---------------------------------------------------------------------------------

/** The rail's Namespaces group: where this user's activity lives, as shares; a row scopes the page to it. */
const namespacesGroup = <M>(
	h: HtmlBuilder<M>,
	namespaces: ReadonlyArray<Readonly<{ name: string; signals: number }>>,
	scope: UserNamespaceScope<M>,
): Html => {
	const total = Arr.reduce(namespaces, 0, (sum, namespace) => sum + namespace.signals)
	if (namespaces.length === 0)
		return detailRailGroup(h, "Namespaces", [
			typography(h, { size: "xs", tone: "subtle" }, ["No namespace recorded in this window"]),
		])
	return detailRailGroup(
		h,
		"Namespaces",
		Arr.map(namespaces, (namespace) => {
			const isActive = namespace.name === scope.active
			const share = total === 0 ? 0 : namespace.signals / total
			const row = (className?: string): Html =>
				vstack(h, { gap: "1", as: "span", className: cn("px-1.5 py-1.5", className) }, [
					hstack(h, { gap: "2", as: "span" }, [
						icon(h, "LayersIcon", { size: 12, className: "shrink-0 text-foreground-subtle" }),
						typography(
							h,
							{ size: "xs", mono: true, truncate: true, className: "flex-1 text-left" },
							[namespace.name],
						),
						typography(h, { size: "2xs", tone: "muted", numeric: true, as: "span" }, [
							formatPercent(share),
						]),
					]),
					meter(h, { value: share, className: "ml-5" }),
				])
			return scope.isPinned
				? row("-mx-1.5")
				: pressable(
						h,
						{
							onClick: scope.onSelect(isActive ? null : namespace.name),
							isSelected: isActive,
							selectedLane: isActive,
							className: "-mx-1.5 block rounded-sm",
						},
						[row()],
					)
		}),
	)
}

/** Above the tab: which namespace the page shows, what that hides, and the way back to all. */
const namespaceScopeBar = <M>(
	h: HtmlBuilder<M>,
	profile: UserProfile,
	scope: UserNamespaceScope<M>,
): Html | null => {
	const all = Arr.map(namespacesOf(profile), (namespace) => namespace.name)
	if (scope.active === null) {
		if (all.length < 2) return null
		return hstack(
			h,
			{ gap: "2", wrap: true, className: "border-b border-border-subtle px-(--page-gutter) py-2.5" },
			[
				icon(h, "LayersIcon", { size: 14, className: "text-foreground-subtle" }),
				typography(h, { size: "xs", tone: "muted", as: "span" }, [
					`Across ${all.length} namespaces: ${Arr.join(all, ", ")}`,
				]),
			],
		)
	}
	const hidden = Arr.filter(all, (name) => name !== scope.active)
	return hstack(
		h,
		{
			gap: "2",
			wrap: true,
			className: "border-b border-border-subtle bg-surface-faint px-(--page-gutter) py-2.5",
		},
		[
			icon(h, "LayersIcon", { size: 14, className: "text-foreground-subtle" }),
			typography(h, { size: "xs", as: "span" }, ["Namespace"]),
			typography(h, { size: "xs", mono: true, weight: "medium", as: "span" }, [scope.active]),
			...(scope.isPinned
				? [
						badge(
							h,
							{
								variant: "tag",
								attributes: [h.Title("Pinned for the whole app in the org menu")],
							},
							["Pinned"],
						),
					]
				: []),
			...(hidden.length === 0
				? []
				: [
						typography(h, { size: "xs", tone: "muted", as: "span" }, [
							`· ${hidden.length} more ${hidden.length === 1 ? "namespace" : "namespaces"} hidden (${Arr.join(hidden, ", ")})`,
						]),
					]),
			button(
				h,
				{
					variant: "link",
					size: "xs",
					className: "ml-auto h-auto p-0",
					attributes: [h.OnClick(scope.isPinned ? scope.onClearPin : scope.onSelect(null))],
				},
				[scope.isPinned ? "Clear pin" : "Show all namespaces"],
			),
		],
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
const activityDetail = <M>(h: HtmlBuilder<M>, detail: string): Html =>
	typography(
		h,
		{ size: "2xs", tone: "muted", mono: true, truncate: true, attributes: [h.Title(detail)] },
		Arr.flatMap(Str.split(detail, PROPERTY), (part) => {
			if (part === "") return []
			const pair = PAIR.exec(part)
			return pair === null
				? [part]
				: [
						pair[1] ?? "",
						typography(h, { size: "2xs", mono: true, tone: "soft", as: "span" }, [pair[2] ?? ""]),
					]
		}),
	)

/** One timeline row; a row with a page (a replay, an MCP session, a trace) is a link to it. */
const activityRow = <M>(h: HtmlBuilder<M>, item: ActivityItem, timeZone: string): Html =>
	selectableRow(
		h,
		{
			isSelected: false,
			href: item.href ?? undefined,
			className:
				item.href === null
					? ACTIVITY_ROW_CLASS
					: `group ${ACTIVITY_ROW_CLASS} hover:bg-surface-faint active:bg-surface-faint`,
		},
		[
			typography(h, { size: "xs", mono: true, numeric: true, tone: "muted" }, [
				clockOf(item.atMs, timeZone),
			]),
			// The tile turns red on a failure; the tag always names the kind in its own colour.
			toneGlyph(h, { iconName: KIND_ICON[item.kind], tone: activityTone(item) }),
			vstack(h, { gap: "1", className: "min-w-0" }, [
				hstack(h, { gap: "2", className: "min-w-0" }, [
					badge(h, { variant: "tag", className: cn("shrink-0", TONE_SOFT[KIND_TONE[item.kind]]) }, [
						KIND_LABEL[item.kind],
					]),
					typography(h, { size: "xs", weight: "medium", truncate: true }, [item.title]),
				]),
				activityDetail(h, item.detail),
			]),
			item.href === null
				? h.span([h.AriaHidden(true)], [])
				: hstack(
						h,
						{
							gap: "1",
							as: "span",
							className: "text-muted-foreground group-hover:text-primary",
						},
						[
							typography(h, { size: "xs", as: "span" }, [KIND_ACTION[item.kind]]),
							icon(h, "ChevronRightIcon", { size: 12 }),
						],
					),
		],
	)

/** One timeline across every signal, newest first, grouped by day. */
const activityBody = <M>(h: HtmlBuilder<M>, items: ReadonlyArray<ActivityItem>, clock: Clock): Html => {
	if (Arr.isReadonlyArrayEmpty(items)) return noRows(h, "No activity from this user in this window")
	const sorted = Arr.sort(
		items,
		Order.flip(Order.mapInput(Order.Number, (item: ActivityItem) => item.atMs)),
	)
	const days = Arr.groupBy(sorted, (item) => dayKey(item.atMs, clock.timeZone))
	const order = Arr.dedupe(Arr.map(sorted, (item) => dayKey(item.atMs, clock.timeZone)))
	return vstack(
		h,
		{ gap: "4" },
		Arr.map(order, (key) => {
			const dayItems = days[key] ?? []
			const first = dayItems[0]
			return vstack(h, { as: "section" }, [
				eyebrow(h, { className: "px-2.5 pb-1" }, [
					first === undefined ? key : dayLabel(first.atMs, clock),
				]),
				dividedList(
					h,
					{ as: "div" },
					Arr.map(dayItems, (item) => activityRow(h, item, clock.timeZone)),
				),
			])
		}),
	)
}

// --- tables -------------------------------------------------------------------------------------

/** A tab with no rows in the window. */
const noRows = <M>(h: HtmlBuilder<M>, text: string): Html => emptyMessage(h, { dashed: true }, [text])

/** A tab the org's warehouse cannot answer: said plainly, never demo rows. */
const unavailableTab = <M>(h: HtmlBuilder<M>, iconName: IconName, title: string, description: string): Html =>
	empty(h, [
		emptyHeader(h, [
			emptyMedia(h, { variant: "icon" }, [icon(h, iconName)]),
			emptyTitle(h, [title]),
			emptyDescription(h, [description]),
		]),
	])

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
	h: HtmlBuilder<M>,
	value: string,
	className: string,
	options: Readonly<{
		tone?: "foreground" | "soft" | "muted" | "error" | "warning"
		mono?: boolean
		right?: boolean
	}> = {},
): Html =>
	typography(
		h,
		{
			size: "xs",
			mono: options.mono ?? true,
			numeric: true,
			truncate: true,
			tone: options.tone ?? "foreground",
			as: "span",
			className: `${className}${options.right === true ? " text-right" : ""}`,
			// A text cell that truncates keeps its whole value on hover; figures never need it.
			...(options.right !== true && { attributes: [h.Title(value)] }),
		},
		[value],
	)

const timeCell = <M>(h: HtmlBuilder<M>, atMs: number, clock: Clock, className = "w-20 shrink-0"): Html =>
	h.span(
		[h.Class(className)],
		[
			listRelativeTime(h, {
				value: atMs,
				nowMs: clock.nowMs,
				timeZone: clock.timeZone,
				className: typographyClass({ size: "xs", tone: "muted" }),
			}),
		],
	)

/**
 * The tab's rows, then a footer when the list stops short of the badge's window total, so a
 * "150" badge over a 100-row table says it is showing the latest 100.
 */
export const cappedList = <M>(
	h: HtmlBuilder<M>,
	table: Html,
	shown: number,
	total: number,
	noun: string,
): Html =>
	shown >= total
		? table
		: vstack(h, { gap: "0", className: "min-w-0" }, [
				table,
				toolTableFooter(h, `${formatNumber(shown)} of ${countLabel(total, noun)}`, "· newest first"),
			])

const sessionsBody = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	cappedList(h, sessionsTable(h, detail, clock), detail.sessions.length, detail.profile.sessions, "session")

const eventsBody = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	cappedList(h, eventsTable(h, detail, clock), detail.events.length, detail.profile.events, "event")

const sessionsTable = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	Arr.isReadonlyArrayEmpty(detail.sessions)
		? noRows(h, "No recorded sessions from this user in this window")
		: toolTable(h, [
				toolTableHead(h, [
					th(h, { label: "Started", width: "w-20 shrink-0" }),
					th(h, { label: "Duration", width: "w-16 shrink-0", align: "right" }),
					th(h, { label: "Pages", width: "w-12 shrink-0", align: "right" }),
					th(h, { label: "Errors", width: "w-12 shrink-0", align: "right" }),
					th(h, { label: "Entry → exit", width: `${columnClass({ min: "0" })} pl-4` }),
					th(h, { label: "Device", width: "w-32 shrink-0" }),
					h.span([h.AriaHidden(true), h.Class("w-16 shrink-0")], []),
				]),
				toolTableBody(
					h,
					Arr.map(detail.sessions, (session) =>
						toolTableRow(
							h,
							{ href: hrefOf(AppRoute.Replay({ sessionId: session.sessionId, search: {} })) },
							[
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
									session.exit === null
										? session.entry
										: `${session.entry} → ${session.exit}`,
									"w-0 flex-1 pl-4",
									{ tone: "soft" },
								),
								cellText(h, session.device, "w-32 shrink-0", { tone: "muted", mono: false }),
								hstack(
									h,
									{ gap: "1.5", justify: "end", as: "span", className: "w-16 shrink-0" },
									[
										icon(h, "MediaPlayIcon", { size: 12, className: "text-primary" }),
										typography(h, { size: "xs", tone: "primary", as: "span" }, ["Watch"]),
									],
								),
							],
						),
					),
				),
			])

/** The Service lane: wide enough for most names, and the full name on hover for longer ones. */
const SERVICE_LANE = columnClass({ width: "44", shrink: false })

const serviceCell = <M>(h: HtmlBuilder<M>, service: string): Html =>
	serviceLabel(h, { serviceName: service, size: "xs", className: SERVICE_LANE })

/** The issue's workflow state as the errors hub draws it; a fingerprint not yet an issue says so. */
const issueStatus = <M>(h: HtmlBuilder<M>, status: UserDetail["issues"][number]["status"]): Html =>
	status === null
		? typography(h, { size: "xs", tone: "muted", as: "span" }, ["Not an issue yet"])
		: hstack(h, { gap: "1.5", as: "span" }, [
				// The label beside it says the state; the ring's own aria-label would say it twice.
				hstack(h, { align: "stretch", inline: true, as: "span", attributes: [h.AriaHidden(true)] }, [
					workflowRingIcon(h, status, 12),
				]),
				typography(h, { size: "xs", tone: "soft", truncate: true, as: "span" }, [
					WORKFLOW_LABEL[status],
				]),
			])

/** The issues the user hit, most hits first; each opens its issue page. */
const errorsBody = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html => {
	if (detail.profile.issues === null)
		return unavailableTab(
			h,
			"CircleWarningIcon",
			"Errors are not linked to users here",
			"This warehouse's schema predates per-user errors. Apply the latest schema, and new errors name the user that hit them.",
		)
	if (Arr.isReadonlyArrayEmpty(detail.issues))
		return noRows(h, `This user hit no errors in this window. ${ATTRIBUTION_NOTE}`)
	return vstack(h, { gap: "2" }, [
		typography(h, { size: "xs", tone: "muted" }, [ATTRIBUTION_NOTE]),
		toolTable(h, [
			toolTableHead(h, [
				th(h, { label: "Issue", width: columnClass({ min: "0" }) }),
				th(h, { label: "Service", width: SERVICE_LANE }),
				th(h, { label: "Hits", width: "w-16 shrink-0", align: "right" }),
				th(h, { label: "Last seen", width: "w-20 shrink-0 pl-2" }),
				th(h, { label: "Status", width: "w-28 shrink-0" }),
			]),
			toolTableBody(
				h,
				Arr.map(detail.issues, (issue) =>
					toolTableRow(
						h,
						issue.href === null ? { className: "h-12" } : { href: issue.href, className: "h-12" },
						[
							vstack(h, { gap: "0", className: "w-0 min-w-0 flex-1" }, [
								typography(h, { size: "xs", mono: true, tone: "error", truncate: true }, [
									issue.type,
								]),
								typography(h, { size: "2xs", tone: "muted", truncate: true }, [
									issue.message,
								]),
							]),
							serviceCell(h, issue.service),
							cellText(h, formatNumber(issue.hits), "w-16 shrink-0", {
								right: true,
								mono: false,
							}),
							timeCell(h, issue.lastSeenMs, clock, "w-20 shrink-0 pl-2"),
							h.span([h.Class("w-28 shrink-0")], [issueStatus(h, issue.status)]),
						],
					),
				),
			),
		]),
	])
}

/** A request this slow reads as a warning. */
const SLOW_MS = 2000

const latencyCell = <M>(h: HtmlBuilder<M>, ms: number, className = "w-20 shrink-0"): Html =>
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
const operationsTable = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	toolTable(h, [
		toolTableHead(h, [
			th(h, { label: "Operation", width: columnClass({ min: "0" }) }),
			th(h, { label: "Requests", width: "w-20 shrink-0", align: "right" }),
			th(h, { label: "Failed", width: "w-20 shrink-0", align: "right" }),
			th(h, { label: "P50", width: "w-20 shrink-0", align: "right" }),
			th(h, { label: "P95", width: "w-20 shrink-0", align: "right" }),
			th(h, { label: "Last seen", width: LAST_SEEN_LANE }),
		]),
		toolTableBody(
			h,
			Arr.map(detail.operations, (operation) =>
				toolTableRow(h, { href: operation.href, className: "h-12" }, [
					vstack(h, { gap: "0.5", className: "w-0 min-w-0 flex-1" }, [
						typography(h, { size: "xs", mono: true, truncate: true }, [operation.name]),
						serviceLabel(h, { serviceName: operation.service, size: "2xs", tone: "muted" }),
					]),
					cellText(h, formatNumber(operation.requests), "w-20 shrink-0", {
						right: true,
						mono: false,
					}),
					cellText(
						h,
						operation.errors === 0
							? EMPTY_VALUE
							: formatPercent(operation.errors / operation.requests, { floor: 0.001 }),
						"w-20 shrink-0",
						{ right: true, mono: false, tone: operation.errors === 0 ? "muted" : "error" },
					),
					latencyCell(h, operation.p50Ms),
					latencyCell(h, operation.p95Ms),
					timeCell(h, operation.lastSeenMs, clock, LAST_SEEN_LANE),
				]),
			),
		),
	])

/** The latest requests, repeats folded into one row that opens the run's slowest. */
const recentRequestsTable = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	toolTable(h, [
		toolTableHead(h, [
			th(h, { label: "Time", width: "w-20 shrink-0" }),
			th(h, { label: "Request", width: columnClass({ min: "0" }) }),
			th(h, { label: "Service", width: SERVICE_LANE }),
			th(h, { label: "Duration", width: "w-20 shrink-0", align: "right" }),
			th(h, { label: "Status", width: "w-16 shrink-0", align: "right" }),
		]),
		toolTableBody(
			h,
			Arr.map(foldRepeats(detail.traces), (run) =>
				toolTableRow(h, { href: run.slowest.href }, [
					timeCell(h, run.newest.atMs, clock),
					hstack(h, { gap: "2", as: "span", className: "w-0 min-w-0 flex-1" }, [
						typography(h, { size: "xs", mono: true, truncate: true, as: "span" }, [
							run.newest.rootSpan,
						]),
						...(run.count === 1
							? []
							: [
									badge(
										h,
										{ variant: "muted", size: "sm", mono: true, className: "shrink-0" },
										[`×${formatNumber(run.count)}`],
									),
								]),
					]),
					serviceCell(h, run.newest.service),
					latencyCell(h, run.slowest.durationMs),
					cellText(h, run.newest.status, "w-16 shrink-0", {
						right: true,
						mono: false,
						tone: run.newest.isError ? "error" : "muted",
					}),
				]),
			),
		),
	])

/** The user's requests: a per-operation summary over the window, then the latest ones. */
const tracesBody = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	indexedTabState(detail.profile.requests, detail.traces) === "unindexed"
		? unavailableTab(h, "LayersIcon", "Requests are not indexed per user here", UNINDEXED_DESCRIPTION)
		: Arr.isReadonlyArrayEmpty(detail.traces)
			? noRows(h, "No requests from this user in this window")
			: vstack(h, { gap: "8", className: "min-w-0" }, [
					...(Arr.isReadonlyArrayEmpty(detail.operations)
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
							]),
					requestSection(
						h,
						"Recent requests",
						formatNumber(detail.traces.length),
						"Newest first, repeats folded",
						cappedList(
							h,
							recentRequestsTable(h, detail, clock),
							detail.traces.length,
							detail.profile.requests ?? detail.traces.length,
							"request",
						),
					),
				])

/** One block of the Traces tab: its titled, counted heading over its table. */
const requestSection = <M>(h: HtmlBuilder<M>, title: string, count: string, hint: string, body: Html): Html =>
	vstack(h, { gap: "3", className: "min-w-0" }, [sectionHeading(h, { as: "h3", title, count, hint }), body])

/** The user's log lines; one inside a trace opens it. */
const logsBody = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	indexedTabState(detail.profile.logs, detail.logs) === "unindexed"
		? unavailableTab(h, "FileIcon", "Logs are not indexed per user here", UNINDEXED_DESCRIPTION)
		: Arr.isReadonlyArrayEmpty(detail.logs)
			? noRows(h, "No logs from this user in this window")
			: toolTable(h, [
					toolTableHead(h, [
						th(h, { label: "Time", width: "w-20 shrink-0" }),
						th(h, { label: "Level", width: "w-16 shrink-0" }),
						th(h, { label: "Service", width: SERVICE_LANE }),
						th(h, { label: "Message", width: columnClass({ min: "0" }) }),
					]),
					toolTableBody(
						h,
						Arr.map(detail.logs, (log) =>
							toolTableRow(h, log.href === null ? {} : { href: log.href }, [
								timeCell(h, log.atMs, clock),
								h.span(
									[h.Class("w-16 shrink-0")],
									[severityBadge(h, { severity: log.severity })],
								),
								serviceCell(h, log.service),
								cellText(h, log.body, "w-0 flex-1"),
							]),
						),
					),
				])

const eventsTable = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	Arr.isReadonlyArrayEmpty(detail.events)
		? noRows(h, "No product events from this user in this window")
		: toolTable(h, [
				toolTableHead(h, [
					th(h, { label: "Time", width: "w-20 shrink-0" }),
					th(h, { label: "Event", width: "w-44 shrink-0" }),
					th(h, { label: "Source", width: "w-20 shrink-0" }),
					th(h, { label: "Page / properties", width: columnClass({ min: "0" }) }),
				]),
				toolTableBody(
					h,
					Arr.map(detail.events, (event) =>
						toolTableRow(h, {}, [
							timeCell(h, event.atMs, clock),
							cellText(h, event.name, "w-44 shrink-0"),
							h.span(
								[h.Class("w-20 shrink-0")],
								[badge(h, { variant: "tag" }, [event.source])],
							),
							cellText(h, event.detail, "w-0 flex-1", { tone: "muted" }),
						]),
					),
				),
			])

/** The user's MCP sessions on every MCP server; each row opens that server's session page. */
const mcpBody = <M>(h: HtmlBuilder<M>, detail: UserDetail, clock: Clock): Html =>
	Arr.isReadonlyArrayEmpty(detail.mcpSessions)
		? noRows(h, "No MCP sessions from this user in this window")
		: toolTable(h, [
				toolTableHead(h, [
					th(h, { label: "Started", width: "w-20 shrink-0" }),
					th(h, { label: "Server", width: columnClass({ min: "0" }) }),
					th(h, { label: "Client", width: "w-36 shrink-0" }),
					th(h, { label: "Calls", width: "w-12 shrink-0", align: "right" }),
					th(h, { label: "Failed", width: "w-12 shrink-0", align: "right" }),
					th(h, { label: "Tools", width: "w-12 shrink-0", align: "right" }),
					th(h, { label: "Duration", width: "w-16 shrink-0", align: "right" }),
				]),
				toolTableBody(
					h,
					Arr.map(detail.mcpSessions, (session) =>
						toolTableRow(
							h,
							{
								href: session.href,
								attributes: [h.Key(`${session.service}/${session.sessionId}`)],
							},
							[
								timeCell(h, session.firstSeenMs, clock),
								serviceLabel(h, {
									serviceName: session.service,
									size: "xs",
									className: "w-0 flex-1",
								}),
								hstack(h, { gap: "2", as: "span", className: "w-36 shrink-0" }, [
									clientIcon(h, session.client, 12),
									typography(h, { size: "xs", truncate: true, as: "span" }, [
										session.client,
									]),
									...kindTag(h, session.kind),
								]),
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
									formatLatency(session.lastSeenMs - session.firstSeenMs),
									"w-16 shrink-0",
									{
										right: true,
										mono: false,
										tone: "muted",
									},
								),
							],
						),
					),
				),
			])

const tabBody = <M>(h: HtmlBuilder<M>, detail: UserDetail, tab: UserTab, clock: Clock): Html => {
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
export const userDetailBody = <M>(
	h: HtmlBuilder<M>,
	detail: UserDetail,
	options: UserDetailOptions<M>,
): Html => {
	const clock = { nowMs: options.nowMs, timeZone: options.timeZone }
	const content = options.tabContent ?? tabBody(h, detail, options.tab, clock)
	const calendar = options.tab === "activity" ? options.calendar : undefined
	return vstack(h, { shrink: true, className: "@container/panel" }, [
		userStats(h, detail.profile),
		namespaceScopeBar(h, detail.profile, options.namespace),
		h.div(
			[h.Class("min-w-0 px-(--page-gutter) py-5")],
			[
				calendar === undefined
					? content
					: vstack(h, { gap: "6" }, [
							activityCalendar(h, { ...calendar, nowMs: clock.nowMs }),
							content,
						]),
			],
		),
	])
}
