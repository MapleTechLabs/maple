// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/status-pages/$pageId`: the header and tabs, then the live page, its incidents, its maintenance,
 * its settings, or the screen right after it went live.
 */
import type { StatusPageComponentStatus } from "@maple/domain"
import type { V2StatusPage } from "@maple/domain/http/v2"
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import type { MenuEntry, MenuItemEntry } from "@maple/views/kit/MenuView"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import {
	COMPONENT_STATUS_LABEL,
	COMPONENT_STATUS_TONE,
	hasUnpublishedChanges,
	pageStatus,
} from "../../../../page/status-pages/shared/derive"
import { denialReason } from "../../../../page/kit/session-grants"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailActions, DetailTitle, DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { LinkTabStrip } from "../../../kit/LinkTabStrip"
import { RelativeTime } from "../../../kit/RelativeTime"
import { publicPageLink, statusPageHref, statusPagesHref } from "../api"
import { openMenuEntries } from "../open-page"
import { StatusPageNotFound } from "../StatusPageNotFound"
import { PAGE_MENU_ID } from "./core"
import type { EditorTab } from "./location"
import { EditorMessage as Msg } from "./messages"
import {
	canBreakGlass,
	canManage,
	componentsOf,
	type Ctx,
	failureOf,
	grantsModel,
	incidentsOf,
	locationOf,
	monitorsOf,
	pageIdOf,
	pageOf,
	pageUrlOf,
	statusReadsFailure,
	statusReadsReady,
} from "./reads"
import { AddressLine } from "./view-live"
import { LivePage } from "./view-canvas"
import { EditorDialogs, PanelSheet } from "./view-dialogs"
import { IncidentsTab, isEmptyTab, MaintenanceTab, openIncidentCount, PostButton } from "./view-incidents"
import { LiveView } from "./view-live"
import { sectionLabel, SettingsLayout, SettingsView } from "./view-settings"

export type H = Html.H<Msg>

/** What every time cell reads: the clock and the viewer's zone. */
export type TimeInputs = Readonly<{ nowMs: number; timeZone: string }>

/** The banner a visitor sees now: the worst component, from what is loaded. */
const overallOf = (c: Ctx): StatusPageComponentStatus =>
	pageStatus(componentsOf(c), monitorsOf(c), incidentsOf(c))

const muted = { size: "xs", tone: "muted" } as const

/** Where the page stands with visitors: live since when, a draft, or changes on their way. */
const StateLine = (h: H, c: Ctx, page: V2StatusPage) => {
	if (page.draft) return Typography(h, muted).children("Draft. Nothing is public until you publish.")
	if (page.last_publish_error !== null)
		return Typography(h, { size: "xs", tone: "destructive" }).children(
			`Last publish failed: ${page.last_publish_error}`,
		)
	if (page.published_at === null) return Typography(h, muted).children("Publishing within a minute")
	if (hasUnpublishedChanges(page)) return Typography(h, muted).children("Changes go out within a minute")
	return Typography(h, muted).children(
		RelativeTime(h, {
			value: page.published_at,
			nowMs: c.model.nowMs ?? 0,
			timeZone: c.props.context.timeZone,
			prefix: "Live, published",
		}),
	)
}

/**
 * Open the public page or the dev preview, then the page's own actions. An internal page has no
 * public address to post to, so it has no break-glass token.
 */
const menuEntries = (c: Ctx, page: V2StatusPage): ReadonlyArray<MenuEntry<Msg>> => {
	const hasBreakGlass = canBreakGlass(c) && page.visibility !== "internal"
	const remove: MenuItemEntry<Msg> = {
		_tag: "Item",
		value: "delete",
		label: "Delete",
		icon: "TrashIcon",
		variant: "destructive",
	}
	const lockedRemove: MenuItemEntry<Msg> = {
		...remove,
		isDisabled: true,
		tooltip: { content: [denialReason("status_pages:edit")] },
	}
	return [
		...openMenuEntries<Msg>(publicPageLink(page, pageUrlOf(c, page))),
		{ _tag: "Separator" },
		...(hasBreakGlass
			? ([{ _tag: "Item", value: "break-glass", label: "Break-glass token", icon: "KeyIcon" }] as const)
			: []),
		...(hasBreakGlass ? ([{ _tag: "Separator" }] as const) : []),
		canManage(c) ? remove : lockedRemove,
	]
}

const PublishButton = (h: H, c: Ctx) =>
	GatedControl(h, grantsModel(c), "status_pages:edit", (isDisabled) => {
		const button = Button(h, { size: "sm", isLoading: c.model.isPublishing, isDisabled }, [
			Icon(h, "PaperPlaneIcon"),
			"Publish page",
		])
		return isDisabled ? button : button.on("click", Msg.ClickedPublish())
	})

/** Incidents and Maintenance lead with posting one; the other tabs with the page itself. */
const HeaderActions = (h: H, c: Ctx, page: V2StatusPage) => {
	const tab = locationOf(c).tab
	if (tab === "incidents" || tab === "maintenance") {
		const kind = tab === "incidents" ? "incident" : "maintenance"
		// An empty tab's own empty state carries the button.
		return DetailActions(h).children(isEmptyTab(c, kind) ? [] : [PostButton(h, c, kind)])
	}
	return DetailActions(h).children(
		page.draft && PublishButton(h, c),
		RowActionsMenu(h, {
			key: PAGE_MENU_ID,
			id: PAGE_MENU_ID,
			entries: menuEntries(c, page),
			label: "Page actions",
			onEmit: (event) =>
				event._tag === "SelectedItem" ? Msg.PickedPageMenuItem({ value: event.value }) : undefined,
		}),
	)
}

const TAB_LABELS = {
	page: "Live page",
	incidents: "Incidents",
	maintenance: "Maintenance",
	settings: "Settings",
} as const satisfies Record<Exclude<EditorTab, "live">, string>

const TABS = ["page", "incidents", "maintenance", "settings"] as const

const Tabs = (h: H, c: Ctx, page: V2StatusPage) => {
	const current = locationOf(c).tab
	const open = openIncidentCount(c)
	return LinkTabStrip(
		h,
		"Status page views",
		Arr.map(TABS, (tab) => ({
			key: tab,
			href: statusPageHref(page.id, tab === "page" ? undefined : tab),
			label: TAB_LABELS[tab],
			count: tab === "incidents" && open > 0 ? open : undefined,
			countTone: "error" as const,
			isCurrent: current === tab,
			isRouteActive: current === tab,
		})),
	)
}

/** Over a draft's live page: nothing is public yet, and Publish page in the header changes that. */
const DraftCallout = (h: H) =>
	Alert(h, { variant: "info", size: "sm", role: "status" }).children(
		Icon(h, "LockIcon"),
		AlertTitle(h).children("This page is a draft"),
		AlertDescription(h).children(
			"Visitors can't see it yet. Add your monitors and pick a look under Settings, then click Publish page.",
		),
	)

/** The statuses' reads failed, or are still on their way: the tabs that list or draw them wait. */
const AwaitingReads = (h: H, c: Ctx) =>
	Option.match(statusReadsFailure(c), {
		onSome: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load the page's components",
				onRetry: Msg.ClickedRetry(),
				className: "py-12",
			}),
		onNone: () =>
			statusReadsReady(c)
				? null
				: h.div.attr("aria-busy", "true").children(Skeleton(h, { className: "h-[560px] w-full" })),
	})

const Body = (h: H, c: Ctx, page: V2StatusPage, time: TimeInputs) => {
	const location = locationOf(c)
	if (location.tab === "live") return LiveView(h, c, page)
	if (location.tab === "settings" && location.section !== "monitors")
		return SettingsView(h, c, page, location.section)
	const waiting = AwaitingReads(h, c)
	if (waiting !== null) return waiting
	switch (location.tab) {
		case "settings":
			return SettingsView(h, c, page, location.section)
		case "incidents":
			return IncidentsTab(h, c, time)
		case "maintenance":
			return MaintenanceTab(h, c, time)
		case "page":
			return canManage(c) && page.draft
				? VStack(h, { gap: "4", className: "min-h-0 flex-1" }).children(
						DraftCallout(h),
						LivePage(h, c, page),
					)
				: LivePage(h, c, page)
	}
}

const Loaded = (h: H, c: Ctx, page: V2StatusPage) => {
	const time = { nowMs: c.model.nowMs ?? 0, timeZone: c.props.context.timeZone }
	const overall = overallOf(c)
	const hasStatus = statusReadsReady(c) && componentsOf(c).length > 0
	const location = locationOf(c)
	return h.div.class("contents").children(
		DashboardPage(
			h,
			{
				titleContent: DetailTitle(h, {
					title: [page.name],
					adornment: page.draft
						? Badge(h, { variant: "meta" }).children("Draft, not public")
						: hasStatus
							? Badge(h, { variant: COMPONENT_STATUS_TONE[overall] }).children(
									COMPONENT_STATUS_LABEL[overall],
								)
							: // An empty adornment, as the Foldkit page drew it: the title keeps its badge layout.
								h.text(""),
					meta: [
						HStack(h, {
							align: "center",
							wrap: true,
							as: "span",
							className: "gap-x-3 gap-y-1",
						}).children(StateLine(h, c, page), AddressLine(h, c, page)),
					],
				}),
				actions: HeaderActions(h, c, page),
				tabs: Tabs(h, c, page),
				gap: "md",
				// Settings and the Live page own their scrolling: Settings' panes each scroll alone,
				// and the Live page's frame takes exactly the height left, so the page never scrolls.
				fill: location.tab === "settings" || location.tab === "page",
				// The Live page's frame takes the height under the header, so only it stays pinned.
				unpinHeaderOnMobile: location.tab !== "page",
			},
			[
				location.tab === "settings"
					? SettingsLayout(h, c, page, location.section, Body(h, c, page, time))
					: location.tab === "page"
						? VStack(h, {
								className: "min-h-0 flex-1 px-(--page-gutter) pb-(--page-gutter)",
							}).children(Body(h, c, page, time))
						: Body(h, c, page, time),
			],
		),
		PanelSheet(h, c, time),
		...EditorDialogs(h, c, page, time),
	)
}

const NotFound = (h: H, c: Ctx) => DashboardPage(h, {}, [StatusPageNotFound(h, c.props.pageId)])

export const EditorView = (h: H, c: Ctx) => {
	if (pageIdOf(c) === null) return NotFound(h, c)
	const failure = failureOf(c.queries.page)
	if (Option.isSome(failure))
		return failure.value.code === "status_page_not_found"
			? NotFound(h, c)
			: DashboardPage(h, {}, [
					ErrorState(h, {
						failure: failure.value,
						title: "Couldn't load the status page",
						onRetry: Msg.ClickedRetry(),
					}),
				])
	return Option.match(pageOf(c), {
		onNone: () =>
			DashboardPage(h, { titleContent: DetailTitleSkeleton(h) }, [
				Skeleton(h, { className: "h-9 w-1/2" }),
				Skeleton(h, { className: "h-48 w-full" }),
			]),
		onSome: (page) => Loaded(h, c, page),
	})
}

/** The H1 names the page; a tab adds its name, and Settings its section. */
export const breadcrumbsOf = (c: Ctx): ReadonlyArray<BreadcrumbEntry> => {
	const page = Option.getOrUndefined(pageOf(c))
	const { tab, section } = locationOf(c)
	return [
		{ label: "Status pages", href: statusPagesHref() },
		...(page === undefined
			? []
			: tab === "page" || tab === "live"
				? [{ label: page.name }]
				: [
						{ label: page.name, href: statusPageHref(page.id) },
						...(tab === "settings"
							? [
									{ label: TAB_LABELS.settings, href: statusPageHref(page.id, "settings") },
									{ label: sectionLabel(section) },
								]
							: [{ label: TAB_LABELS[tab] }]),
					]),
	]
}

/** Whether the page read is still the first one: nothing to show yet. */
export const isPageLoading = (c: Ctx): boolean => AsyncResult.isInitial(c.queries.page)
