import { Option, Array as Arr, String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Submodel } from "foldkit"
import { button } from "@maple/views/ui/button"
import { menuPopup } from "@maple/views/ui/dropdown-menu"
import { pageLayoutRoot } from "@maple/views/ui/page-layout"
import { hstack } from "@maple/views/ui/stack"
import {
	sidebarContent,
	sidebarDesktop,
	sidebarInset,
	sidebarMobile,
	sidebarWrapper,
} from "@maple/views/ui/sidebar"
import * as Tooltip from "@maple/views/ui/tooltip"
import { typography } from "@maple/views/ui/typography"
import { placementOf, popupIdOf, triggerIdOf } from "./menus"
import { billingBanners } from "./billing-banners"
import { getNoCardTrial } from "../page/kit/billing/plan-gating"
import * as SupportChannelView from "./support-channel-view"
import { Message } from "./message"
import { type Model, type ShellClerk, shellAudience } from "./model"
import { MeasureSidebarOverflow, PositionMenu } from "./mounts"
import { isMenuKey } from "./update"
import { menuContent } from "./view-menus"
import { navGroupSections, pinnedGroup, shellNavGroups } from "./view-nav"
import {
	NO_TIP,
	type RailTip,
	shellOnCallStatus,
	shellSidebarFooter,
	shellSidebarHeader,
} from "./view-sidebar"
import { isPillShown, onCallDetail } from "./oncall"
import { type BreadcrumbEntry, hidesTopbarConnect, topbar } from "./view-topbar"
import { type LiftedRail, splitPageRails } from "@maple/views/ui/page-rails"
import { filterSheet, filterSheetTrigger, rightSheet, rightSheetTrigger } from "./view-page-sheets"
import { FLAGGED_HREFS } from "./palette/entries"
import { paletteView } from "./palette/view"
import { shortcutsDialogView } from "./palette/shortcuts-view"
import { paletteContextOf } from "./update-palette"
import type { SourceLink } from "./source-link"

export type { BreadcrumbEntry } from "./view-topbar"

/** The sidebar's three regions, shared by the desktop rail and the mobile sheet. */
const sidebarRegions = (
	h: HtmlBuilder<Message>,
	model: Model,
	currentPath: string,
	clerk: ShellClerk | null,
	tip: RailTip = NO_TIP,
): ReadonlyArray<Html> => [
	shellSidebarHeader(h, model, clerk, tip),
	sidebarContent(
		h,
		[...navGroupSections(h, model, currentPath, tip, clerk), ...pinnedGroup(h, model, currentPath)],
		[h.OnMount(MeasureSidebarOverflow())],
	),
	shellSidebarFooter(h, model, currentPath, clerk, tip),
]

const RAIL_TIP_PREFIX = "shell-rail-tip-"

/** The rows that carry a rail tooltip: Search, the nav rows, the on-call pill, the footer links. */
const railTipTitles = (model: Model, clerk: ShellClerk | null): ReadonlyArray<string> => {
	const onCall = shellOnCallStatus(model)
	return [
		"Search",
		...Arr.flatMap(shellNavGroups(clerk), (group) => Arr.map(group.items, (item) => item.title)),
		...(isPillShown(onCall) ? [onCallDetail(onCall)] : []),
		...(shellAudience(clerk) === "operator" ? ["Sources", "Settings"] : []),
	]
}

/** The desktop rail; collapsed, its rows share one Tooltip naming the row (`tooltip={title}`). */
const desktopSidebar = (
	h: HtmlBuilder<Message>,
	model: Model,
	currentPath: string,
	clerk: ShellClerk | null,
): Html => {
	const isInstant = model.isSidebarToggleInstant
	if (model.isSidebarOpen)
		return sidebarDesktop(
			h,
			"expanded",
			sidebarRegions(h, model, currentPath, clerk),
			undefined,
			isInstant,
		)
	return h.submodel({
		slotId: "shell-rail-tooltip",
		model: model.railTooltip,
		view: Tooltip.view,
		viewInputs: {
			toView: ({ trigger, portal }) =>
				sidebarDesktop(
					h,
					"collapsed",
					[
						...sidebarRegions(h, model, currentPath, clerk, (title) =>
							trigger(`${RAIL_TIP_PREFIX}${title}`),
						),
						...(portal === null ? [] : [portal]),
					],
					undefined,
					isInstant,
				),
			toContent: (triggerId) => [Str.slice(RAIL_TIP_PREFIX.length)(triggerId)],
			triggerIds: Arr.map(railTipTitles(model, clerk), (title) => `${RAIL_TIP_PREFIX}${title}`),
		},
		toParentMessage: (message) => Message.GotRailTooltipMessage({ message }),
	})
}

export type FrameInputs = Readonly<{
	currentPath: string
	/** Clerk mode: the user, orgs and customer the sidebar and banners read. */
	clerk?: ShellClerk | null
	breadcrumbs: ReadonlyArray<BreadcrumbEntry>
	/** `PageLayout.Body` itself (`page/kit/dashboard-page.ts`): the page's filters, content and right rail. */
	page: () => Html
	/** `DashboardPage`'s `topbarActions`, after the shell's own buttons. */
	topbarActions: () => Html
	/** The page's source, linked from the top bar. */
	sourceLink?: SourceLink | null
}>

const supportChannelDialog = (h: HtmlBuilder<Message>, model: Model, clerk: ShellClerk): Html =>
	h.submodel({
		slotId: "shell-support-channel",
		model: model.supportChannel,
		view: SupportChannelView.view,
		viewInputs: { email: Option.flatMapNullishOr(clerk.maybeUser, (user) => user.email) },
		toParentMessage: (message) => Message.GotSupportChannelMessage({ message }),
	})

/** Not dismissible, a stale bundle may not read what the new build writes. */
const appUpdatePill = (h: HtmlBuilder<Message>): Html =>
	hstack(
		h,
		{
			gap: "3",
			attributes: [h.Role("status")],
			// Dark popover barely clears the page, so it lifts a step and takes the control highlight.
			// z-1: page action bars carry a z-index (save bars and footers z-10+, bulk bar z-40), so they cover it.
			className:
				"fixed right-4 bottom-4 z-1 rounded-full border border-input bg-popover py-1 pr-1 pl-3.5 shadow-popup before:pointer-events-none before:absolute before:inset-0 before:rounded-full before:shadow-control dark:bg-secondary sm:right-8 sm:bottom-8",
		},
		[
			typography(h, { size: "sm", tone: "soft" }, ["Maple was updated"]),
			button(h, { shape: "pill", size: "xs", attributes: [h.OnClick(Message.ClickedReload())] }, [
				"Reload",
			]),
		],
	)

const isShellDrawn = (rail: LiftedRail): boolean => !rail.isNative

/** `DashboardLayout.Root` + `Breadcrumbs` + `Body`: sidebar, inset, skip link, top bar, page body. */
export const frameView = Submodel.defineView<Model, Message, FrameInputs>((model, inputs, h) => {
	const page = model.isFilterCollapsed
		? splitPageRails(inputs.page())
		: { body: inputs.page(), maybeFilters: Option.none(), maybeRight: Option.none() }
	const railTriggers = [
		...Option.toArray(Option.map(page.maybeFilters, (rail) => filterSheetTrigger(h, model, rail))),
		...(Option.isSome(page.maybeRight) ? [rightSheetTrigger(h, model)] : []),
	]
	// A native page draws its own rail sheets.
	const railSheets = [
		...Option.toArray(
			Option.map(Option.filter(page.maybeFilters, isShellDrawn), (rail) => filterSheet(h, model, rail)),
		),
		...Option.toArray(
			Option.map(Option.filter(page.maybeRight, isShellDrawn), (rail) => rightSheet(h, model, rail)),
		),
	]
	return sidebarWrapper(
		h,
		[
			...(model.isMobile ? [] : [desktopSidebar(h, model, inputs.currentPath, inputs.clerk ?? null)]),
			sidebarInset(h, [
				h.a(
					[
						h.Class(
							"sr-only focus:not-sr-only focus:absolute focus:z-50 focus:p-4 focus:bg-background focus:text-foreground",
						),
						h.Href("#main-content"),
					],
					["Skip to main content"],
				),
				pageLayoutRoot(h, [
					topbar(
						h,
						model,
						inputs.breadcrumbs,
						inputs.topbarActions(),
						railTriggers,
						!hidesTopbarConnect(inputs.currentPath) &&
							shellAudience(inputs.clerk ?? null) === "operator",
						inputs.sourceLink ?? null,
						inputs.clerk === undefined || inputs.clerk === null
							? null
							: getNoCardTrial(inputs.clerk.customer, inputs.clerk.customerReadAtMs),
					),
					...(inputs.clerk === undefined || inputs.clerk === null
						? []
						: billingBanners(
								h,
								Option.fromNullishOr(inputs.clerk.customer),
								model.isQuotaApproachingDismissed,
								inputs.clerk.customerReadAtMs,
							)),
					page.body,
				]),
				...(model.isAppOutdated ? [appUpdatePill(h)] : []),
				// The rails' sheets below `lg` (each portal moves itself to <body> while open).
				...railSheets,
				// Clerk: the Support menu's shared Slack channel dialog (its portal moves to <body>).
				...(inputs.clerk === undefined || inputs.clerk === null
					? []
					: [supportChannelDialog(h, model, inputs.clerk)]),
			]),
		],
		// A modal sheet hides the page behind it from assistive tech, like Base UI's `aria-hidden` root.
		model.isMobile && model.isMobileNavOpen ? [h.AriaHidden(true)] : [],
	)
})

const mobileNav = (
	h: HtmlBuilder<Message>,
	model: Model,
	currentPath: string,
	clerk: ShellClerk | null,
): Html =>
	sidebarMobile(
		h,
		{ id: "shell-mobile-sidebar", onDismiss: Message.DismissedMobileNav() },
		sidebarRegions(h, model, currentPath, clerk),
	)

const openMenuPopup = (
	h: HtmlBuilder<Message>,
	model: Model,
	currentPath: string,
	clerk: ShellClerk | null,
): ReadonlyArray<Html> =>
	Option.match(model.openMenu, {
		onNone: () => [],
		onSome: ({ menu, maybePosition }) => {
			const placement = placementOf(menu)
			const triggerId = triggerIdOf(menu)
			const popupId = popupIdOf(menu)
			return [
				menuPopup(
					h,
					{
						popupId,
						triggerId,
						side: placement.side,
						align: placement.align,
						className: placement.className,
						maybePosition,
						mount: h.OnMount(
							PositionMenu({
								menu,
								triggerId,
								popupId,
								side: placement.side,
								align: placement.align,
								sideOffset: placement.sideOffset,
							}),
						),
						onDismiss: Message.DismissedMenu(),
						onKeyDown: (key) =>
							isMenuKey(key) ? Option.some(Message.PressedMenuKey({ key })) : Option.none(),
					},
					menuContent(h, model, menu, currentPath, clerk),
				),
			]
		},
	})

export type OverlayInputs = Readonly<{ currentPath: string; clerk?: ShellClerk | null }>

/** Base UI's sheet portal for the mobile nav, after the frame in the app root. */
export const sheetLayerView = Submodel.defineView<Model, Message, OverlayInputs>((model, inputs, h) =>
	model.isMobile && model.isMobileNavOpen
		? mobileNav(h, model, inputs.currentPath, inputs.clerk ?? null)
		: null,
)

/** A box-less holder that always renders, so a portal moved to `<body>` is never an insertion point. */
const layer = (h: HtmlBuilder<Message>, children: ReadonlyArray<Html>): Html =>
	h.div([h.Style({ display: "contents" })], children)

/** The command palette's portal while it is mounted. */
export const paletteLayerView = Submodel.defineView<Model, Message, OverlayInputs>((model, inputs, h) =>
	layer(
		h,
		model.palette === null
			? []
			: [
					paletteView(
						h,
						model.palette,
						{
							context: paletteContextOf(model),
							audience: shellAudience(inputs.clerk ?? null),
							visibleFlagged: Arr.flatMap(shellNavGroups(inputs.clerk ?? null), (group) =>
								Arr.flatMap(group.items, (item) =>
									Arr.filter(
										[item.href, ...Arr.map(item.subItems ?? [], (sub) => sub.href)],
										(href) => FLAGGED_HREFS.has(href),
									),
								),
							),
						},
						(message) => Message.GotPaletteMessage({ message }),
					),
				],
	),
)

/** The shortcuts dialog's portal while it is mounted. */
export const shortcutsLayerView = Submodel.defineView<Model, Message, OverlayInputs>((model, _inputs, h) =>
	layer(
		h,
		model.shortcutsDialog === null
			? []
			: [
					shortcutsDialogView(
						h,
						model.shortcutsDialog,
						model.platform,
						(message) => Message.GotShortcutsDialogMessage({ message }),
						Message.MeasuredShortcutsPanel(),
					),
				],
	),
)

/** Base UI's menu portal for the open menu, last in the app root. */
export const menuLayerView = Submodel.defineView<Model, Message, OverlayInputs>(
	(model, inputs, h) => openMenuPopup(h, model, inputs.currentPath, inputs.clerk ?? null)[0] ?? null,
)
