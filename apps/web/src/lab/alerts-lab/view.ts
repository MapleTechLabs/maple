import type { AlertsLabFixture } from "../alerts-fixture"
import type { AlertsOverviewReady } from "@maple/web-data/alerts/overview"
import { cn } from "@maple/ui/lib/utils"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { alertsEmptyState } from "../../page/alerts/hub/view-empty"
import { inboxTab } from "../../page/alerts/hub/view-inbox"
import {
	DESTINATION_LIST_CONTAINER,
	DESTINATION_ROW_GRID,
	destinationRow,
	HEALTH_WINDOW,
} from "../../page/alerts/hub/view-routing"
import { rulesTab } from "../../page/alerts/hub/view-rules"
import { Message as HubMessageUnion, type Message as HubMessage } from "../../page/alerts/hub/message"
import type { AlertIncidentId } from "@maple/domain/http"
import type { Model as HubModel } from "../../page/alerts/hub/model"
import { underlineTabClass, underlineTabLabel, underlineTabStrip } from "../../page/kit/underline-tabs"
import { button } from "@maple/views/ui/button"
import { icon } from "@maple/views/ui/icon"
import type { Model } from "./model"
import { Array as Arr } from "effect"
import { canManageAlerts, canRespondToIncidents, gatedControl } from "../../page/kit/session-grants"

type AlertsTab = "inbox" | "rules" | "routing"

/** Fills the lab column and caps at a desktop width; a fixed width overflowed narrower columns. */
export const FRAME_CLASS = "w-full max-w-[1200px] overflow-hidden rounded-md border bg-background"
const ALERTS_TABS: ReadonlyArray<{ value: AlertsTab; label: string }> = [
	{ value: "inbox", label: "Inbox" },
	{ value: "rules", label: "Rules" },
	{ value: "routing", label: "Routing" },
]

export const section = <M>(
	h: HtmlBuilder<M>,
	id: string,
	title: string,
	children: ReadonlyArray<Html>,
): Html =>
	h.section(
		[h.Id(id), h.Class("scroll-mt-6 space-y-3")],
		[
			h.h2(
				[h.Class("font-mono text-xs text-muted-foreground")],
				["#", id, " ", h.span([h.Class("text-foreground")], [title])],
			),
			...children,
		],
	)

/** The `/alerts` header and tab strip around one tab's body, at a desktop width. */
const alertsFrame = <M>(
	h: HtmlBuilder<M>,
	hub: HubModel,
	tab: AlertsTab,
	data: AlertsOverviewReady,
	child: Html,
): Html => {
	const counts = new Map<AlertsTab, number>([
		["inbox", data.openIncidents.length],
		["rules", data.rules.length],
		["routing", 0],
	])
	return h.div(
		[h.Class(FRAME_CLASS)],
		[
			h.div(
				[h.Class("space-y-3 border-b px-4 pt-4")],
				[
					h.div(
						[h.Class("flex items-center justify-between gap-4")],
						[
							h.p([h.Class("text-sm font-medium")], ["Alerts"]),
							gatedControl(h, hub, "alerts:manage", (isDisabled) =>
								button(h, { size: "sm", isDisabled }, [
									icon(h, "PlusIcon"),
									tab === "routing" ? "Add destination" : "New rule",
								]),
							),
						],
					),
					underlineTabStrip(
						h,
						{ label: "Alerts sections", bleed: false, divided: false },
						Arr.map(ALERTS_TABS, (entry) => {
							const count = counts.get(entry.value) ?? 0
							return h.span(
								[h.Class(underlineTabClass(entry.value === tab))],
								[
									underlineTabLabel(h, entry.label),
									...(count > 0
										? [
												h.span(
													[
														h.Class(
															cn(
																"font-mono text-xs font-normal tabular-nums",
																entry.value === "inbox"
																	? "text-severity-error"
																	: "text-muted-foreground",
															),
														),
													],
													[String(count)],
												),
											]
										: []),
								],
							)
						}),
					),
				],
			),
			h.div([h.Class("p-6")], [child]),
		],
	)
}

type HubInputs = Readonly<{
	fixture: AlertsLabFixture
	status: Model["status"]
	timeZone: string
	nowMs: number
}>

/** As the hub passes it: `null` for a viewer who may not respond, whose rows carry no button. */
const inboxAcknowledge = (hub: HubModel) =>
	canRespondToIncidents(hub)
		? {
				onAcknowledge: (incidentId: AlertIncidentId, acknowledged: boolean) =>
					HubMessageUnion.ClickedAcknowledgeIncident({ incidentId, acknowledged }),
				pendingIds: hub.acknowledgingIncidentIds,
			}
		: null

/** The sections the hub's views draw, run against the lab's hub Model. */
export const hubSections = Submodel.defineView<HubModel, HubMessage, HubInputs>((hub, inputs, h) => {
	const { fixture } = inputs
	const routing = { destinations: fixture.destinations, timeZone: inputs.timeZone, nowMs: inputs.nowMs }
	return h.div(
		[h.Class("space-y-12")],
		[
			section(h, "inbox", "Inbox: one firing, one acknowledged, one held", [
				alertsFrame(
					h,
					hub,
					"inbox",
					fixture.overview,
					inboxTab(h, fixture.overview, inboxAcknowledge(hub)),
				),
			]),
			section(h, "inbox-quiet", "Inbox: nothing firing, two blind spots", [
				alertsFrame(
					h,
					hub,
					"inbox",
					fixture.quiet,
					inboxTab(h, fixture.quiet, inboxAcknowledge(hub)),
				),
			]),
			section(h, "rules", "Rules", [
				alertsFrame(
					h,
					hub,
					"rules",
					fixture.overview,
					rulesTab(h, hub, {
						data: fixture.overview,
						destinations: fixture.destinations,
						status: inputs.status ?? undefined,
						emptyState: alertsEmptyState(h, {
							canEdit: canManageAlerts(hub),
							hasDestinations: true,
							serviceName: undefined,
							onAddDestination: undefined,
						}),
					}),
				),
			]),
			section(h, "routing", "Routing: destinations and delivery health", [
				alertsFrame(
					h,
					hub,
					"routing",
					fixture.overview,
					h.div(
						[h.Class(cn("overflow-hidden rounded-md border", DESTINATION_LIST_CONTAINER))],
						[
							h.div(
								[],
								[
									h.div(
										[
											h.Class(
												cn(
													DESTINATION_ROW_GRID,
													"border-b px-4 py-2 text-xs text-muted-foreground",
												),
											),
										],
										[
											h.span([], ["Destination"]),
											h.span(
												[h.Class("hidden @min-[760px]/destinations:block")],
												["Type"],
											),
											h.span(
												[h.Class("hidden @min-[760px]/destinations:block")],
												["Last ", String(HEALTH_WINDOW), " attempts"],
											),
											h.span(
												[
													h.Class(
														"hidden text-right @min-[760px]/destinations:block",
													),
												],
												["Last delivered"],
											),
											h.span([h.Class("hidden @min-[760px]/destinations:block")], []),
										],
									),
									h.ul(
										[h.Class("divide-y")],
										Arr.map(fixture.destinations, (destination) =>
											destinationRow(h, hub, routing, {
												destination,
												recent: Arr.filter(
													fixture.deliveries,
													(event) => event.destinationId === destination.id,
												).slice(0, HEALTH_WINDOW),
											}),
										),
									),
								],
							),
						],
					),
				),
			]),
		],
	)
})
