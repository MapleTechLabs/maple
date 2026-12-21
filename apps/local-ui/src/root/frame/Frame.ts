/**
 * Local's frame around the open page: the sidebar (a sheet below `md`), the mobile header, and in
 * the content column either the page (with the stale-data notice over it) or a connection screen.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { AppTooltip } from "@maple/views/kit/AppTooltip"
import { FillRegion } from "@maple/views/kit/ScrollRegion"
import { SidebarInset, SidebarTrigger, SidebarWrapper } from "@maple/views/kit/Sidebar"
import { HStack } from "@maple/views/kit/Stack"
import { Option } from "effect"
import { isRangeKey } from "../../lib/time"
import type { TimeFormat } from "../../lib/local-time"
import { type Location, queryOf } from "../../route"
import { connectionOf } from "../../server/derive"
import { describeNotice, UNKNOWN_SHOWN } from "../status"
import { DisconnectedState, RejectedState } from "./ConnectionStates"
import { Lockup, StaleNotice } from "./FrameParts"
import { AppSidebar, MobileSidebar, type SidebarInputs } from "./LocalSidebar"

export type FrameInputs<M> = SidebarInputs<M> &
	Readonly<{
		location: Location
		rememberedRange: string
		timeFormat: TimeFormat
		/** Below `md` the sidebar is a sheet. */
		isMobile: boolean
		isSidebarOpenMobile: boolean
		/** Results were on screen, so a gone server keeps the views under the notice. */
		hasCache: boolean
		installMethod: string
		onSelectInstall: (method: string) => M
		onRetryConnection: M
		onRetryStaleData: M
		onDismissMobileNav: M
		onSkipToMain: M
	}>

/** Section links carry the cross-cutting context: the service filter and the range. */
export const sectionQuery = (location: Location, rememberedRange: string): URLSearchParams => {
	const query = queryOf(location)
	const fromUrl = query.get("range")
	const next = new URLSearchParams({ range: isRangeKey(fromUrl) ? fromUrl : rememberedRange })
	// Logs spells its picks `services`; the other pages filter one `service`, so only a single pick carries.
	const services = query.getAll("services")
	const service = query.get("service") ?? (services.length === 1 ? services[0] : undefined)
	if (service) next.set("service", service)
	return next
}

/**
 * Only a server that is really gone (or refusing this page) swaps the views out. A gone server
 * with results on screen keeps them, and the notice says so.
 */
const MainContent = <M, R>(h: Html.H<M>, inputs: FrameInputs<M>, page: View.Content<M, R>) => {
	const connection = connectionOf(inputs.server)
	const isDisconnected = connection.status === "disconnected"
	if (isDisconnected && !inputs.hasCache)
		return DisconnectedState(h, {
			env: inputs.env,
			installMethod: inputs.installMethod,
			onSelectInstall: inputs.onSelectInstall,
			onRetry: inputs.onRetryConnection,
		})
	if (connection.status === "rejected" && connection.rejection !== null)
		return RejectedState(h, connection.rejection, inputs.onRetryConnection)
	if (connection.status === "rejected") return page
	const nowMs = Option.match(inputs.server, { onNone: () => 0, onSome: (server) => server.checkedAtMs })
	const notice = describeNotice({
		isDisconnected,
		isBusy: Option.exists(inputs.server, (server) => server.reachability === "busy"),
		shown: UNKNOWN_SHOWN,
		nowMs,
		timeFormat: inputs.timeFormat,
	})
	return [page, notice !== null && StaleNotice(h, notice, inputs.onRetryStaleData)]
}

export const Frame = <M, R>(h: Html.H<M>, inputs: FrameInputs<M>, page: View.Content<M, R>) => {
	const isSheetOpen = inputs.isMobile && inputs.isSidebarOpenMobile
	return h.div.attr("id", "app").children(
		// The app tooltip every `tooltipTrigger` opens; Local never toasts, so no toast regions.
		AppTooltip(h, { key: "app-tooltip" }),
		SidebarWrapper(h, "min-h-dvh")
			// A modal sheet hides the page behind it from assistive tech, like Base UI's `aria-hidden` root.
			.attr("aria-hidden", isSheetOpen ? "true" : undefined)
			.children(
				h.a
					.attrs({
						class: "sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:top-2 focus-visible:start-2 focus-visible:z-60 focus-visible:rounded-md focus-visible:bg-background focus-visible:px-3 focus-visible:py-2 focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
						href: "#main-content",
					})
					.on("click", inputs.onSkipToMain, { preventDefault: true })
					.children("Skip to main content"),
				!inputs.isMobile && AppSidebar(h, inputs),
				SidebarInset(h, "h-dvh text-foreground").children(
					HStack(h, {
						as: "header",
						gap: "2",
						className: "h-12 shrink-0 border-b px-4 md:hidden",
					}).children(
						SidebarTrigger(h, {
							state: inputs.isSidebarOpen ? "expanded" : "collapsed",
							className: "-ml-1",
						}).on("click", inputs.onToggleSidebar),
						Lockup(h),
					),
					FillRegion(h)
						.attrs({ id: "main-content", role: "main", tabindex: "-1" })
						.children(MainContent(h, inputs, page)),
				),
			),
		// Base UI's sheet portals, after the frame.
		isSheetOpen && MobileSidebar(h, inputs, inputs.onDismissMobileNav),
	)
}
