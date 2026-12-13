// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alerts hub's update: the clock, filters, the Inbox keys and the row menus; outcomes in `./update-outcomes`. */
import { defaultDestinationForm } from "@maple/web-data/alerts/form-utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { handoffMs } from "../model/shared/oncall-schedules"
import { newSloHref } from "../model/shared/slo-commands"
import { alertsHref, createHref, incidentHref } from "../../../kit/alert-links"
import { focusedIndexOf, listKeyAction } from "../../../kit/list-keys"
import { newMonitorHref } from "../../../kit/uptime/commands"
import { ReconnectOrgCollections } from "../../../app-requests"
import { type HubSection, RefreshHubReads } from "../../../queries/alerts-hub"
import { RefreshAlertsSnapshots } from "../../../queries/alerts-snapshot"
import { RefreshAlertFlows } from "../../../queries/alert-flows"
import { navigate, navigateTo, rowPick, ScrollFocusedIncident, toggleDestination } from "./actions"
import { ENTRY_MODEL, type HubDef, SILENCE_SHEET } from "./def"
import { resolveStatus } from "./derive"
import { inboxIncidents, isOverviewLive, type HubState, listOf, stateOf } from "./state"
import { outcomeUpdate } from "./update-outcomes"
import { AcknowledgeIncident, DismissHubSheet, PushHubSheet, ReadHubClock } from "./writes"

type Impl = Parameters<typeof HubDef.make>[0]
export type HubUpdate = Extract<Impl["update"], { readonly TickedClock: unknown }>
export type Step = Parameters<HubUpdate["TickedClock"]>[0]

export const hubState = ($: Step): HubState => stateOf($.props, $.model, $.queries)

/** Re-read at most every 5 minutes, and at once when a shift the list shows has handed off. */
const SCHEDULES_MAX_AGE_MS = Num.multiply(5, 60_000)

const isSchedulesStale = (s: HubState, nowMs: number): boolean => {
	const readAt = s.schedulesReadAtMs
	if (readAt === null || s.schedules._tag !== "Loaded") return false
	// A re-read asked since the last answer (failing, or in flight) waits the max age, not every tick.
	const askedAt = s.model.schedulesAskedAtMs
	if (askedAt !== null && askedAt > readAt && Num.subtract(nowMs, askedAt) < SCHEDULES_MAX_AGE_MS)
		return false
	return (
		Num.subtract(nowMs, readAt) >= SCHEDULES_MAX_AGE_MS ||
		Arr.some(listOf(s.schedules), (schedule) => Option.exists(handoffMs(schedule), (at) => at <= nowMs))
	)
}

export const hubHref = ($: Step): string => alertsHref($.props.search, $.props.tab)

export const hubInit: Impl["init"] = ($) => $.set(ENTRY_MODEL).run(ReadHubClock.make({}))

const refresh = (section: HubSection) => RefreshHubReads.make({ section })

export const hubUpdate: HubUpdate = {
	TickedClock: ($, { nowMs }) => {
		const s = hubState($)
		return isSchedulesStale(s, nowMs)
			? $.evolve({ nowMs, schedulesAskedAtMs: nowMs }).run(refresh("schedules"))
			: $.evolve({ nowMs })
	},
	TickedClockAgain: ($) => $.run(ReadHubClock.make({})),
	// Live rules/incidents sync gave up before answering: read the plain-HTTP `/v2` snapshots and reconnect once.
	// Once both live streams deliver rows, clear the fallback flag and bump `syncAttempt` so a later outage fetches fresh data.
	ChangedLiveSync: ($, { isUnavailable }) => {
		if (isUnavailable) {
			if ($.model.isSnapshotRequested) return $.model
			const next = $.evolve({ isSnapshotRequested: true })
			return $.model.isDestinationsSnapshotRequested ? next : next.run(ReconnectOrgCollections.make({}))
		}
		return $.model.isSnapshotRequested && isOverviewLive($.queries)
			? $.evolve({ isSnapshotRequested: false, syncAttempt: Num.increment($.model.syncAttempt) })
			: $.model
	},
	// Live destinations sync gave up before answering: read the plain-HTTP `/v2` destinations and reconnect once.
	// Once live destinations deliver rows, clear the fallback flag and bump `destinationsSyncAttempt` for any later outage.
	ChangedDestinationsLiveSync: ($, { isUnavailable }) => {
		if (isUnavailable) {
			if ($.model.isDestinationsSnapshotRequested) return $.model
			const next = $.evolve({ isDestinationsSnapshotRequested: true })
			return $.model.isSnapshotRequested ? next : next.run(ReconnectOrgCollections.make({}))
		}
		return $.model.isDestinationsSnapshotRequested
			? $.evolve({
					isDestinationsSnapshotRequested: false,
					destinationsSyncAttempt: Num.increment($.model.destinationsSyncAttempt),
				})
			: $.model
	},
	// Reconnect live collections; after a failed snapshot wait on live sync afresh, and while
	// showing a degraded snapshot also re-read the HTTP fallback so stale rows refresh right away.
	ClickedRetryLoad: ($) => {
		const s = hubState($)
		const reconnect = ReconnectOrgCollections.make({})
		const resetOverview = $.model.isSnapshotRequested && s.isLoadFailed
		const resetDestinations = $.model.isDestinationsSnapshotRequested && s.isDestinationsFailed
		if (resetOverview || resetDestinations) {
			const stillShowingSnapshot =
				($.model.isSnapshotRequested && !resetOverview) ||
				($.model.isDestinationsSnapshotRequested && !resetDestinations)
			const next = $.evolve({
				isSnapshotRequested: resetOverview ? false : $.model.isSnapshotRequested,
				isDestinationsSnapshotRequested: resetDestinations
					? false
					: $.model.isDestinationsSnapshotRequested,
				syncAttempt: resetOverview ? Num.increment($.model.syncAttempt) : $.model.syncAttempt,
				destinationsSyncAttempt: resetDestinations
					? Num.increment($.model.destinationsSyncAttempt)
					: $.model.destinationsSyncAttempt,
			})
			return stillShowingSnapshot
				? next.run(reconnect, RefreshAlertsSnapshots.make({}))
				: next.run(reconnect)
		}
		return $.model.isSnapshotRequested || $.model.isDestinationsSnapshotRequested
			? $.run(reconnect, RefreshAlertsSnapshots.make({}))
			: $.run(reconnect)
	},
	ClickedRetryRoutingFlows: ($) => $.run(RefreshAlertFlows.make({})),
	PressedListKey: ($, { key }) => {
		const ids = Arr.map(inboxIncidents(hubState($)), (incident) => incident.id)
		const action = listKeyAction(key, focusedIndexOf(ids, $.model.focusedIncidentId), ids.length)
		if (action._tag === "Focus") {
			const focusedIncidentId = action.index === null ? null : (ids[action.index] ?? null)
			const next = $.evolve({ focusedIncidentId })
			return focusedIncidentId === null ? next : next.run(ScrollFocusedIncident.make({}))
		}
		const id = action._tag === "Open" ? ids[action.index] : undefined
		return id === undefined ? $.model : $.run(navigateTo(incidentHref(id)))
	},
	ChangedSection: ($) =>
		$.model.focusedIncidentId === null ? $.model : $.evolve({ focusedIncidentId: null }),
	ChangedRulesQuery: ($, { value }) => $.evolve({ rulesQuery: value }),
	ClickedStatusFilter: ($, { bucket }) =>
		$.run(
			navigate(
				{
					...$.props.search,
					status: resolveStatus($.props.search.status) === bucket ? undefined : bucket,
				},
				$.props.tab,
			),
		),
	ClickedClearRuleFilters: ($) =>
		$.evolve({ rulesQuery: "" }).run(navigate({ ...$.props.search, status: undefined }, $.props.tab)),
	// The status and service belong to the signal view: plain Inbox drops them.
	ClickedInboxSignal: ($, { signal }) =>
		$.run(
			signal === null
				? navigate(
						{
							...$.props.search,
							signal: undefined,
							anomalyStatus: undefined,
							serviceName: undefined,
						},
						$.props.tab,
					)
				: navigate({ ...$.props.search, signal, anomalyStatus: undefined }, "inbox"),
		),
	ClickedIncidentStatus: ($, { status }) =>
		$.run(
			navigate(
				{ ...$.props.search, anomalyStatus: status === "open" ? undefined : status },
				$.props.tab,
			),
		),
	ClickedClearInboxService: ($) =>
		$.run(navigate({ ...$.props.search, serviceName: undefined }, $.props.tab)),
	ClickedShowAllRules: ($) => $.evolve({ isShowingAllRules: true }),
	ClickedAcknowledgeIncident: ($, { incidentId, acknowledged }) =>
		$.model.acknowledgingIncidentIds.includes(incidentId)
			? $.model
			: $.evolve({ acknowledgingIncidentIds: (ids) => [...ids, incidentId] }).run(
					AcknowledgeIncident.make({ incidentId, acknowledged }),
				),
	// "New rule" chevron: the telemetry rule editor, the uptime check form or the SLO form.
	PickedNewRule: ($, { value }) => {
		const serviceName = $.props.search.serviceName
		return $.run(
			navigateTo(
				value === "uptime"
					? newMonitorHref({ serviceName })
					: value === "slo"
						? newSloHref({ serviceName })
						: value === "anomaly"
							? createHref({ serviceName, template: "anomaly" })
							: createHref({ serviceName }),
			),
		)
	},
	PickedRowAction: ($, { menuId, value }) => {
		const pick = rowPick(hubState($), menuId, value)
		return pick._tag === "None"
			? $.model
			: pick._tag === "Model"
				? $.set(pick.model)
				: $.set(pick.model).run(pick.command)
	},
	ClickedToggleDestination: ($, { destinationId }) =>
		Option.match(toggleDestination(hubState($), destinationId), {
			onNone: () => $.model,
			onSome: (command) => $.run(command),
		}),
	ClickedNewDestination: ($) =>
		$.evolve({
			destinationDialog: { form: defaultDestinationForm(), editingId: null },
			openings: (n) => Num.increment(n),
		}),
	ClosedDestinationDialog: ($) => $.evolve({ destinationDialog: null }),
	FailedLoadProviderLogo: ($, { type }) =>
		$.model.brokenLogos.includes(type) ? $.model : $.evolve({ brokenLogos: (logos) => [...logos, type] }),
	// A delete in flight holds its dialog open.
	ClosedDeleteDialog: ($) => {
		const model = $.model
		const destinationId = model.confirmDeleteId
		return $.evolve({
			confirmDeleteId:
				destinationId !== null && model.deletingDestinationIds.includes(destinationId)
					? destinationId
					: null,
			confirmDeleteMonitorId: model.deletingMonitorId === null ? null : model.confirmDeleteMonitorId,
			confirmDeleteChainId: model.deletingChainId === null ? null : model.confirmDeleteChainId,
			deleteChainError: model.deletingChainId === null ? null : model.deleteChainError,
			isDeleteChainInUse: model.deletingChainId === null ? false : model.isDeleteChainInUse,
			confirmDeleteScheduleId: model.deletingScheduleId === null ? null : model.confirmDeleteScheduleId,
			deleteScheduleError: model.deletingScheduleId === null ? null : model.deleteScheduleError,
			confirmDeleteWindowId: model.deletingWindowId === null ? null : model.confirmDeleteWindowId,
		})
	},
	ChangedUptimeQuery: ($, { value }) => $.evolve({ uptimeQuery: value }),
	ClickedUptimeStatus: ($, { filter }) => $.evolve({ uptimeStatus: filter }),
	ChangedUptimeKind: ($, { kind }) => $.evolve({ uptimeKind: kind }),
	ClickedClearUptimeFilters: ($) => $.evolve({ uptimeQuery: "", uptimeStatus: "all", uptimeKind: "all" }),
	ClickedRetryMonitors: ($) => $.run(refresh("monitors")),
	ClickedRetrySlos: ($) => $.run(refresh("slos")),
	ClickedRetryChains: ($) => $.run(refresh("chains"), refresh("schedules")),
	ClickedRetrySchedules: ($) => $.run(refresh("schedules")),
	ClickedRetrySilences: ($) => $.run(refresh("silences")),
	ClickedRetryWindows: ($) => $.run(refresh("windows")),
	ClickedNewSilence: ($) =>
		$.props.search.sheet === SILENCE_SHEET && !$.model.isSilenceDismissed
			? $.model
			: $.evolve({ isSilenceDismissed: false, openings: (n) => Num.increment(n) }).run(
					PushHubSheet.make({ href: hubHref($), id: SILENCE_SHEET }),
				),
	// The panel closed itself (Cancel, Escape, a save): its `?sheet=` goes now.
	ClosedSilenceDialog: ($) =>
		$.evolve({ isSilenceDismissed: true }).run(
			DismissHubSheet.make({ href: hubHref($), id: SILENCE_SHEET }),
		),
	ClearedSheet: ($) => $.evolve({ isSilenceDismissed: false }),
	DroppedSheet: ($, { sheet }) => $.run(DismissHubSheet.make({ href: hubHref($), id: sheet })),
	// Defaults are read off the clock: wait for it rather than open on 1970.
	ClickedNewWindow: ($) =>
		$.model.nowMs === null
			? $.model
			: $.evolve({ windowDialog: { window: null }, openings: (n) => Num.increment(n) }),
	ClosedWindowDialog: ($) => $.evolve({ windowDialog: null }),
	ClickedClearWindowFilter: ($) => $.run(navigate({ ...$.props.search, window: undefined }, $.props.tab)),
	...outcomeUpdate,
}
