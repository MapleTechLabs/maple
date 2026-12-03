// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Local's sidebar: the lockup, the grouped nav, the ingest pill and the Connect popover. */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import {
	Popover,
	PopoverDescription,
	PopoverPortal,
	PopoverTitle,
	PopoverWithTrigger,
} from "@maple/views/kit/Popover"
import {
	SidebarContent,
	SidebarDesktop,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarMobile,
	SidebarRail,
	SidebarTrigger,
} from "@maple/views/kit/Sidebar"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, type Option } from "effect"
import type { LocalEnv } from "../../env"
import { ConnectGuide } from "../../native/kit/SignalEmptyState"
import type { AppRoute } from "../../route"
import { hrefFor } from "../../route"
import type { ServerState } from "../../server/state"
import { activeSection, NAV_GROUPS } from "../nav"
import { IngestStatus, Lockup } from "./FrameParts"

export const CONNECT_POPOVER_ID = "connect"

export type SidebarInputs<M> = Readonly<{
	route: AppRoute
	/** The context every section link carries (range, service filter). */
	linkQuery: URLSearchParams
	env: LocalEnv
	server: Option.Option<ServerState>
	isSidebarOpen: boolean
	/** Loud until the first telemetry lands, a quiet outline after. */
	hasIngested: boolean
	isConnectOpen: boolean
	onConnectOpenChange: (open: boolean) => M
	onToggleSidebar: M
}>

const Note = <M>(h: Html.H<M>) =>
	Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
		"Recording browser sessions? Point",
		" ",
		InlineCode(h).children("@maple-dev/browser"),
		" at the same endpoint.",
	)

/** The connect button: a popover with the local ingest endpoint and exporter env. */
const ConnectButton = <M>(h: Html.H<M>, inputs: SidebarInputs<M>) =>
	Popover(h, {
		key: CONNECT_POPOVER_ID,
		props: { id: CONNECT_POPOVER_ID, open: inputs.isConnectOpen, side: "right", align: "end" },
		onEmit: (event): M => inputs.onConnectOpenChange(event._tag === "RequestedOpen"),
		view: (popover) =>
			h.div.class("contents").children(
				PopoverWithTrigger(
					h,
					popover,
					popover.trigger(
						Button(
							h,
							{
								variant: inputs.hasIngested ? "outline" : "default",
								size: "sm",
								className:
									"flex-1 justify-start gap-2 group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:flex-none group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0",
								slot: "popover-trigger",
							},
							[
								Icon(h, "ConnectionIcon"),
								h.span.class("group-data-[collapsible=icon]:hidden").children("Connect"),
							],
						).attr("aria-label", "Connect your app"),
					),
					PopoverPortal(h, popover, {
						className: "w-[min(26rem,calc(100vw-2rem))]",
						hasTitle: true,
						hasDescription: true,
					}).children(
						inputs.isConnectOpen &&
							h.div
								.class("space-y-4")
								.children(
									h.div
										.class("space-y-1")
										.children(
											PopoverTitle(h, CONNECT_POPOVER_ID, "text-base").children(
												"Connect your app",
											),
											PopoverDescription(h, CONNECT_POPOVER_ID, "text-xs").children(
												"Point your OpenTelemetry SDK at your local Maple to stream traces, logs and metrics.",
											),
										),
									ConnectGuide(h, {
										id: "connect",
										endpoint: inputs.env.otlpEndpoint,
										note: Note(h),
									}),
								),
					),
				),
			),
	})

/** The sidebar's children, shared by the desktop rail and the mobile sheet. */
const SidebarRegions = <M>(h: Html.H<M>, inputs: SidebarInputs<M>) => {
	const active = activeSection(inputs.route)
	return [
		SidebarHeader(h, "h-12 flex-row items-center px-4 group-data-[collapsible=icon]:px-2").children(
			Lockup(h),
		),
		SidebarContent(
			h,
			Arr.map(NAV_GROUPS, (group) =>
				SidebarGroup(h).children(
					SidebarGroupLabel(h, "h-6 text-muted-foreground").children(group.label),
					SidebarGroupContent(h).children(
						SidebarMenu(h).children(
							Arr.map(group.items, (item) =>
								SidebarMenuItem(h).children(
									SidebarMenuButton(h, {
										rail: "active",
										isActive: active === item.section,
										href: hrefFor(`/${item.section}`, inputs.linkQuery),
										hasTooltip: true,
									})
										.attr("aria-current", active === item.section ? "page" : undefined)
										.children(
											Icon(h, item.icon, { size: 18 }),
											h.span.children(item.label),
										),
								),
							),
						),
					),
				),
			),
		),
		SidebarFooter(h).children(
			IngestStatus(h, inputs.server, inputs.env.port),
			HStack(h, { gap: "1", className: "group-data-[collapsible=icon]:flex-col" }).children(
				ConnectButton(h, inputs),
				SidebarTrigger(h, {
					state: inputs.isSidebarOpen ? "expanded" : "collapsed",
					className: "hidden size-8 md:inline-flex",
				}).on("click", inputs.onToggleSidebar),
			),
		),
		SidebarRail(h).on("click", inputs.onToggleSidebar),
	]
}

/** The sidebar above `md`. */
export const AppSidebar = <M>(h: Html.H<M>, inputs: SidebarInputs<M>) =>
	SidebarDesktop(h, { state: inputs.isSidebarOpen ? "expanded" : "collapsed" }, SidebarRegions(h, inputs))

/** The sidebar below `md`: the same children in the kit's left sheet. */
export const MobileSidebar = <M>(h: Html.H<M>, inputs: SidebarInputs<M>, onDismiss: M) =>
	SidebarMobile(h, { id: "local-mobile-sidebar", onDismiss }, SidebarRegions(h, inputs))
