import { Mount, type View } from "effect/ui"
import { APP } from "@/app"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { MenuPopup } from "@maple/views/kit/DropdownMenu"
import { PageLayoutRoot } from "@maple/views/kit/PageLayout"
import {
	SidebarContent,
	SidebarDesktop,
	SidebarInset,
	SidebarMobile,
	SidebarWrapper,
} from "@maple/views/kit/Sidebar"
import { HStack } from "@maple/views/kit/Stack"
import { Tooltip, TooltipPortal } from "@maple/views/kit/Tooltip"
import { Typography } from "@maple/views/kit/Typography"
import type { PopupPosition } from "@maple/views/kit/anchor"
import { Option, String as Str } from "effect"
import { type Menu, placementOf, popupIdOf, triggerIdOf } from "./menu"
import { MeasureSidebarOverflow, MountMobileSheet, PositionShellMenu } from "./frame-mounts"
import { NO_TIP, type RailTip } from "./OnCallPill"

// The shell frame (Effect UI), as `shell/view`'s `frameView` and its layers: the desktop sidebar (the
// collapsed rail's rows sharing one kit Tooltip), the inset with the skip link, the page layout (top
// bar, banners, page body), the update pill and the Support channel dialog; the mobile nav sheet and
// the open menu's popup are layers the root draws after it. The root owns every piece of state.

/** The sidebar's three regions, the same for the desktop rail and the mobile sheet. */
export type SidebarRegions<M, R = never> = Readonly<{
	header: View.Content<M, R>
	nav: View.Children<M, R>
	footer: View.Content<M, R>
}>

export interface FrameInputs<M, R = never> {
	readonly isMobile: boolean
	readonly isSidebarOpen: boolean
	readonly isMobileNavOpen: boolean
	/** The sidebar's regions; `tip` makes a row the collapsed rail's tooltip trigger. */
	readonly sidebar: (tip: RailTip) => SidebarRegions<M, R>
	readonly topbar: View.Content<M, R>
	/** Clerk: the billing banners above the page body. */
	readonly banners: View.Children<M, R>
	/** The page body (`PageLayout.Body`). */
	readonly page: View.Content<M, R>
	/** The server serves a newer build than this tab. */
	readonly isAppOutdated: boolean
	readonly onReload: M
	/** Clerk: the Support menu's shared Slack channel dialog. */
	readonly supportChannel: View.Content<M, R> | null
}

const RAIL_TIP_ID = "shell-rail-tooltip"
const RAIL_TIP_PREFIX = "shell-rail-tip-"

const regionsOf = <M, R>(h: Html.H<M>, regions: SidebarRegions<M, R>) => [
	regions.header,
	SidebarContent(h, regions.nav).onMount(MeasureSidebarOverflow()),
	regions.footer,
]

/** The desktop rail; collapsed, its rows share one Tooltip naming the row (`tooltip={title}`). */
const DesktopSidebar = <M, R>(h: Html.H<M>, inputs: FrameInputs<M, R>) => {
	if (inputs.isSidebarOpen)
		return SidebarDesktop(h, { state: "expanded" }, regionsOf(h, inputs.sidebar(NO_TIP)))
	return Tooltip(h, {
		key: RAIL_TIP_ID,
		props: { id: RAIL_TIP_ID, side: "right", align: "center" },
		view: (tooltip) =>
			SidebarDesktop(h, { state: "collapsed" }, [
				...regionsOf(
					h,
					inputs.sidebar((builder, title) =>
						tooltip.trigger(builder, `${RAIL_TIP_PREFIX}${title}`),
					),
				),
				TooltipPortal(h, tooltip)?.children(Str.slice(RAIL_TIP_PREFIX.length)(tooltip.triggerId)),
			]),
	})
}

/** Not dismissible: a stale bundle may not read what the new build writes. */
export const AppUpdatePill = <M>(h: Html.H<M>, onReload: M) =>
	HStack(h, {
		gap: "3",
		// Dark popover barely clears the page, so it lifts a step and takes the control highlight.
		// z-1: page action bars carry a z-index (save bars and footers z-10+, bulk bar z-40), so they cover it.
		className:
			"fixed right-[calc(--spacing(4)+env(safe-area-inset-right))] bottom-[calc(--spacing(4)+env(safe-area-inset-bottom))] rtl:right-auto rtl:left-[calc(--spacing(4)+env(safe-area-inset-left))] z-1 rounded-full border border-input bg-popover py-1 pr-1 pl-3.5 shadow-popup before:pointer-events-none before:absolute before:inset-0 before:rounded-full before:shadow-control dark:bg-secondary sm:right-[calc(--spacing(8)+env(safe-area-inset-right))] sm:bottom-[calc(--spacing(8)+env(safe-area-inset-bottom))]",
	})
		.attrs({ role: "status" })
		.children(
			Typography(h, { size: "sm", tone: "soft" }).children(`${APP.name} was updated`),
			Button(h, { shape: "pill", size: "xs" }, ["Reload"]).on("click", onReload),
		)

/** `DashboardLayout.Root` + `Breadcrumbs` + `Body`: sidebar, inset, skip link, top bar, page body. */
export const ShellFrame = <M, R = never>(h: Html.H<M>, inputs: FrameInputs<M, R>) =>
	SidebarWrapper(h)
		// A modal sheet hides the page behind it from assistive tech, like Base UI's `aria-hidden` root.
		.attrs({ "aria-hidden": inputs.isMobile && inputs.isMobileNavOpen ? "true" : undefined })
		.children(
			h.a
				.attrs({
					class: "sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:top-2 focus-visible:start-2 focus-visible:z-60 focus-visible:rounded-md focus-visible:bg-background focus-visible:px-3 focus-visible:py-2 focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
					href: "#main-content",
				})
				.children("Skip to main content"),
			!inputs.isMobile && DesktopSidebar(h, inputs),
			// Keyed: the sidebar before it comes and goes at the phone breakpoint, and without a key the page
			// was rebuilt with it, dropping what was typed when a phone turned.
			SidebarInset(h)
				.key("inset")
				.children(
					PageLayoutRoot(h).children(inputs.topbar, inputs.banners, inputs.page),
					inputs.isAppOutdated && AppUpdatePill(h, inputs.onReload),
					inputs.supportChannel,
				),
		)

/** Base UI's sheet for the mobile nav; the root draws it after the frame while it is open. */
export const MobileNavSheet = <M, R = never>(
	h: Html.H<M>,
	inputs: Readonly<{ regions: SidebarRegions<M, R>; onDismiss: M }>,
) =>
	SidebarMobile(
		h,
		{ id: "shell-mobile-sidebar", onDismiss: inputs.onDismiss },
		regionsOf(h, inputs.regions),
	)
		// Escape anywhere dismisses it; Base UI's dialog does the same.
		.onMount(MountMobileSheet().pipe(Mount.map(() => inputs.onDismiss)))

export interface OpenMenuInputs<M, R = never> {
	readonly menu: Menu
	readonly maybePosition: Option.Option<PopupPosition>
	readonly content: View.Children<M, R>
	readonly onDismiss: M
	readonly onKeyDown: (key: string) => M | undefined
	readonly onMeasured: (position: PopupPosition) => M
}

/** Base UI's menu portal for the open menu, last in the app root. */
export const OpenMenuLayer = <M, R = never>(h: Html.H<M>, inputs: OpenMenuInputs<M, R>) => {
	const placement = placementOf(inputs.menu)
	const triggerId = triggerIdOf(inputs.menu)
	const popupId = popupIdOf(inputs.menu)
	return MenuPopup(
		h,
		{
			popupId,
			triggerId,
			side: placement.side,
			align: placement.align,
			className: placement.className,
			maybePosition: inputs.maybePosition,
			mount: PositionShellMenu({
				triggerId,
				popupId,
				side: placement.side,
				align: placement.align,
				sideOffset: placement.sideOffset,
			}).pipe(Mount.map(inputs.onMeasured)),
			onDismiss: inputs.onDismiss,
			onKeyDown: inputs.onKeyDown,
		},
		inputs.content,
	)
}
