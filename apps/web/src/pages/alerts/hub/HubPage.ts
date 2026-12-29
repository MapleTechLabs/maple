/** `/alerts` (the Inbox) and `/alerts/<section>`: the incident-first alerts hub. */
import { Component, Subscription } from "effect/ui"
import { isDialogOpen } from "@maple/ui/lib/keyboard"
import { popupId } from "@maple/views/kit/overlay/popup-state.helpers"
import { Array as Arr, Clock, Duration, Effect, Stream } from "effect"
import { pollTicks } from "../../../data/poll"
import { listKeys } from "../../../kit/list-keys"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { destinationDataLayers } from "../../../kit/destination-dialog/data"
import { destinationWriteLayers } from "../../../kit/destination-dialog/messages"
import { AlertDestinationLiveRows, SupportedTimeZones } from "../../../queries/alerts"
import {
	AlertDestinationsSnapshot,
	AlertIncidentsSnapshot,
	AlertRulesSnapshot,
	RefreshAlertsSnapshots,
} from "../../../queries/alerts-snapshot"
import { SaveMaintenanceWindow } from "../maintenance-dialog/messages"
import { ListMonitors } from "../../../queries/alerts-core"
import {
	ListEscalationChains,
	ListHubDeliveries,
	ListHubSchedules,
	ListHubSilences,
	ListMaintenanceWindows,
	ListRoutingDeliveries,
	ListServiceNamespaces,
	ListSloRows,
	RefreshHubReads,
} from "../../../queries/alerts-hub"
import { ListOrgMembers } from "../../../queries/oncall"
import { ListAlertFlows, RefreshAlertFlows } from "../../../queries/alert-flows"
import { GetSmartAlertsShadow, ReadSmartAlertsSettings } from "../../../queries/smart-alerts"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { SaveSilence } from "../silence-dialog/messages"
import { ENTRY_MODEL, HubDef, type HubModel, SILENCE_SHEET } from "./def"
import { HubMessage as Msg } from "./messages"
import { canManageAlerts, inboxIncidents, stateOf } from "./state"
import { hubInit, hubUpdate } from "./update"
import { HubView, NEW_RULE_MENU_ID, TAB_LABEL } from "./view"
import { hubWriteLayers } from "./writes"

/** How often the overview's clock advances. */
const CLOCK_TICK = Duration.seconds(30)

type Impl = Parameters<typeof HubDef.make>[0]

const clockTicks = Subscription.make("alerts-hub-clock", true, () =>
	pollTicks(CLOCK_TICK).pipe(
		Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.TickedClock({ nowMs }))),
	),
)

export const hubSubscriptions: Impl["subscriptions"] = ($) => {
	const s = stateOf($.props, $.model, $.queries)
	const { tab, search } = $.props
	const sheet = search.sheet
	// A `?sheet=` nothing here opens (another section's panel, a made-up id), or a silence panel a
	// viewer who can't silence was linked to, is replaced away.
	const dropped =
		sheet === undefined
			? ""
			: sheet !== SILENCE_SHEET || tab !== "silences"
				? sheet
				: s.isSessionLoaded && !canManageAlerts(s)
					? sheet
					: ""
	return [
		reportBreadcrumbs([
			// Uptime and SLOs are sidebar rows of their own, not Alerts sections.
			...(tab === "uptime" || tab === "slos" ? [] : [{ label: "Alerts", href: "/alerts" }]),
			{ label: TAB_LABEL[tab] },
		]),
		clockTicks,
		// The Inbox's list keys while it lists open incidents; an open menu keeps its arrows.
		Subscription.make("alerts-hub-list-keys", inboxIncidents(s).length > 0, (active) =>
			active
				? listKeys({
						toMessage: (key) => Msg.PressedListKey({ key }),
						isBlocked: () =>
							isDialogOpen() || document.getElementById(popupId(NEW_RULE_MENU_ID)) !== null,
					})
				: Stream.empty,
		),
		Subscription.make("alerts-hub-section", `${tab}|${search.signal ?? ""}`, () =>
			Stream.make(Msg.ChangedSection()),
		),
		Subscription.make("alerts-hub-dropped-sheet", dropped, (id) =>
			id === "" ? Stream.empty : Stream.make(Msg.DroppedSheet()),
		),
		Subscription.make(
			"alerts-hub-cleared-sheet",
			sheet === undefined && $.model.isSilenceDismissed,
			(isCleared) => (isCleared ? Stream.make(Msg.ClearedSheet()) : Stream.empty),
		),
	]
}

/** The page's reads and writes, without the app requests (the island and the lab add theirs). */
export const hubDataLayers = [
	AlertRuleRows.layer,
	AlertIncidentRows.layer,
	AlertRuleStateRows.layer,
	AlertDestinationLiveRows.layer,
	AlertRulesSnapshot.layer,
	AlertIncidentsSnapshot.layer,
	AlertDestinationsSnapshot.layer,
	RefreshAlertsSnapshots.layer,
	ReadSessionGrants.layer,
	ListHubDeliveries.layer,
	ListRoutingDeliveries.layer,
	ListMonitors.layer,
	ListServiceNamespaces.layer,
	ListSloRows.layer,
	ListEscalationChains.layer,
	ListHubSchedules.layer,
	ListOrgMembers.layer,
	ListHubSilences.layer,
	ListMaintenanceWindows.layer,
	ListAlertFlows.layer,
	GetSmartAlertsShadow.layer,
	ReadSmartAlertsSettings.layer,
	RefreshHubReads.layer,
	RefreshAlertFlows.layer,
	SaveSilence.layer,
	// The dialogs' own reads and writes: they mount without their providers, so a lab can fake them.
	...destinationDataLayers,
	...destinationWriteLayers,
	SupportedTimeZones.layer,
	SaveMaintenanceWindow.layer,
	...hubWriteLayers,
] as const

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const hubPageImpl: Impl = {
	init: hubInit,
	update: hubUpdate,
	subscriptions: hubSubscriptions,
	view: (h, model) => HubView(h, stateOf(h.props, model, h.queries)),
}

export { HubProps } from "./def"

export const HubPageNoDeps = HubDef.make(hubPageImpl)

/**
 * The page entered with `seed` over its entry Model (a lab, parity or test state). A lab freezes
 * the clock at the seed's: its fixtures are dated against it.
 */
export const seededHubPage = (seed: Partial<HubModel>, options: Readonly<{ isClockFrozen?: boolean }> = {}) =>
	HubDef.make({
		...hubPageImpl,
		init: ($) => $.set({ ...ENTRY_MODEL, ...seed }),
		subscriptions:
			options.isClockFrozen === true
				? ($) => Arr.filter(hubSubscriptions($), (subscription) => subscription !== clockTicks)
				: hubSubscriptions,
	})

export const HubPage = HubPageNoDeps.pipe(Component.provide([...hubDataLayers, ...appRequestsLayer]))
