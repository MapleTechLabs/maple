import type { UptimeMonitorId } from "@maple/domain"
import type {
	AlertDestinationId,
	AlertMaintenanceWindowId,
	AlertRuleId,
	AlertSilenceId,
	EscalationChainId,
	OnCallScheduleId,
} from "@maple/domain/http"
import type { V2AlertMaintenanceWindow, V2EscalationChain, V2OnCallSchedule } from "@maple/domain/http/v2"
import { isDefaultAnomalyRule } from "@maple/web-data/alerts/anomaly-rule"
import { buildDestinationUpdateParamsV2, destinationToFormState } from "@maple/web-data/alerts/form-utils"
import { rowToAlertDestinationDocument, rowToAlertRuleDocument } from "@maple/web-data/collections/alerts"
import { Array, Option, Result, String as Str } from "effect"
import { AsyncData } from "foldkit"
import type { Command } from "foldkit"
import { Command as FoldkitCommand } from "foldkit"
import * as Keyed from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { requestKey } from "@maple/views/data/request-key"
import type { Resources } from "../../../platform/resources"
import type { AppRoute } from "../../../route"
import * as Dialog from "@maple/views/ui/dialog"
import * as Menu from "@maple/views/ui/menu"
import * as DestinationDialog from "../destination/dialog"
import * as WindowDialog from "../maintenance-dialog/dialog"
import * as SilenceDialog from "../silence-dialog/dialog"
import { isCancelledSilence } from "../shared/silences"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import { alertsHref, createHref, incidentHref, ruleHref } from "../../kit/alert-links"
import { reuseUnchangedRows } from "../../kit/stable-slice"
import { CHAIN_IN_USE_CODE, CHAIN_LIST_LIMIT, chainHref } from "../shared/escalation-chains"
import {
	editScheduleHref,
	handoffMs,
	SCHEDULE_IN_USE_CODE,
	SCHEDULE_LIST_LIMIT,
} from "../shared/oncall-schedules"
import { WINDOW_LIST_LIMIT, windowIdOfParam } from "../shared/maintenance-windows"
import { newSloHref, SLO_LIST_LIMIT } from "../shared/slo-commands"
import { editMonitorHref, newMonitorHref, UPTIME_LIST_LIMIT } from "../../kit/uptime/commands"
import {
	DeleteSchedule,
	FetchHubMembers,
	FetchHubSchedules,
	DeleteChain,
	AcknowledgeIncident,
	TrackAcknowledged,
	DeleteDestination,
	FetchHubChains,
	DeleteMonitor,
	FetchHubMonitors,
	FetchHubSlos,
	FetchServiceNamespaces,
	ToggleMonitor,
	FetchHubDeliveries,
	FetchHubRoutingFlows,
	FetchHubSession,
	FetchRoutingDeliveries,
	ReadHubClock,
	TestDestination,
	ToggleRule,
	UpdateDestination,
	EndHubSilence,
	FetchHubSilences,
	DeleteWindow,
	DismissHubSheet,
	FetchHubWindows,
	PushHubSheet,
	ToggleWindow,
} from "./command"
import { withAcknowledgement } from "../shared/commands"
import { testSendFailureMessage } from "../shared/delivery-failure"
import { inboxIncidentsOf, resolveStatus } from "./derive"
import { focusedIndexOf, listKeyAction, scrollFocusedRowCommand } from "../../kit/list-keys"
import { Message, type RuleBucket } from "./message"
import type { Model } from "./model"
import { acceptGrants, canManageAlerts } from "../../kit/session-grants"

type Return = PageReturn<Model, Message>
type Commands = ReadonlyArray<Command.Command<Message, never, Resources>>
type Requested = Readonly<{ model: Model; commands: Commands }>
export type HubRoute = Extract<AppRoute, { readonly _tag: "Alerts" | "AlertsSection" }>

/** The section and filters a hub route names; a legacy `tab` on `/alerts` is left out. */
const fromRoute = (route: HubRoute): Pick<Model, "tab" | "search"> => {
	if (route._tag === "AlertsSection") return { tab: route.section, search: route.search }
	const { tab: _legacyTab, ...search } = route.search
	return { tab: "inbox", search }
}

const DELETE_DIALOG_ID = "alerts-delete-destination"
const DELETE_MONITOR_DIALOG_ID = "alerts-delete-monitor"
const DELETE_CHAIN_DIALOG_ID = "alerts-delete-chain"
export const DELETE_SCHEDULE_DIALOG_ID = "alerts-delete-schedule"
export const NEW_RULE_MENU_ID = "alerts-new-rule-menu"
export const WINDOW_DIALOG_ID = "alerts-maintenance-window"
const DELETE_WINDOW_DIALOG_ID = "alerts-delete-window"

const updateDeleteDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: {
		...model,
		deleteDialog: step.model,
		confirmDeleteId: step.outMessage?._tag === "Closed" ? null : model.confirmDeleteId,
	},
	commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotDeleteDialogMessage({ message }),
	),
})

const deliveriesKey = (context: PageContext) =>
	requestKey(context.orgId, "alertDeliveries.list", { query: { limit: 100 } })

const requestDeliveries = (model: Model, context: PageContext, mode: Keyed.RequestMode): Requested => {
	const key = deliveriesKey(context)
	return Option.match(Keyed.request(model.deliveries, key, mode), {
		onNone: () => ({ model, commands: [] }),
		onSome: (deliveries) => ({
			model: { ...model, deliveries },
			commands: [FetchHubDeliveries({ key })],
		}),
	})
}

/** The Routing tab mounts its own deliveries read; the overview's stays mounted with the tab counts. */
const requestRoutingDeliveries = (model: Model, context: PageContext, mode: Keyed.RequestMode): Requested => {
	const key = deliveriesKey(context)
	return model.tab !== "routing"
		? { model, commands: [] }
		: Option.match(Keyed.request(model.routingDeliveries, key, mode), {
				onNone: () => ({ model, commands: [] }),
				onSome: (routingDeliveries) => ({
					model: { ...model, routingDeliveries },
					commands: [FetchRoutingDeliveries({ key })],
				}),
			})
}

const silencesKey = (context: PageContext, windowId: AlertMaintenanceWindowId | null) =>
	requestKey(
		context.orgId,
		"alertSilences.list",
		windowId === null ? { query: { limit: 100 } } : { query: { maintenance_window_id: windowId } },
	)

/** The Silences tab reads the org's silences, or one window's, only while it is open. */
const requestSilences = (model: Model, context: PageContext, mode: Keyed.ReadMode): Requested => {
	if (model.tab !== "silences") return { model, commands: [] }
	const windowId = Option.getOrNull(windowIdOfParam(model.search.window))
	return Option.match(Keyed.requestFor(model.silences, silencesKey(context, windowId), mode), {
		onNone: () => ({ model, commands: [] }),
		onSome: (silences) => ({
			model: { ...model, silences },
			commands: [FetchHubSilences({ key: silences.key, windowId })],
		}),
	})
}

const refreshSilences = (model: Model, context: PageContext): Return => {
	const step = requestSilences(model, context, "Supersede")
	return { model: step.model, commands: step.commands }
}

const windowsKey = (context: PageContext) =>
	requestKey(context.orgId, "alertMaintenanceWindows.list", { query: { limit: WINDOW_LIST_LIMIT } })

/** The Maintenance tab lists the windows; the Silences tab names the windows its silences belong to. */
const requestWindows = (model: Model, context: PageContext, mode: Keyed.ReadMode): Requested => {
	const tab = model.tab
	if (tab !== "maintenance" && tab !== "silences") return { model, commands: [] }
	return Option.match(Keyed.requestFor(model.windows, windowsKey(context), mode), {
		onNone: () => ({ model, commands: [] }),
		onSome: (windows) => ({
			model: { ...model, windows },
			commands: [FetchHubWindows({ key: windows.key })],
		}),
	})
}

/**
 * A window changed: its occurrences are silences too. Off the Silences tab the cached silences
 * are dropped, so the next visit reads them again rather than showing the old ones.
 */
const refreshWindows = (model: Model, context: PageContext): Return => {
	const windows = requestWindows(model, context, "Supersede")
	const silences: Requested =
		windows.model.tab === "silences"
			? requestSilences(windows.model, context, "Supersede")
			: { model: { ...windows.model, silences: Keyed.idle() }, commands: [] }
	return { model: silences.model, commands: [...windows.commands, ...silences.commands] }
}

const monitorsKey = (context: PageContext) =>
	requestKey(context.orgId, "uptimeMonitors.list", { query: { limit: UPTIME_LIST_LIMIT } })

const serviceNamespacesKey = (context: PageContext) =>
	requestKey(context.orgId, "serviceOverview.namespaces", { window: "24h" })

/** Read once per visit: a namespace changes far less often than the monitors refresh. */
const requestServiceNamespaces = (model: Model, context: PageContext): Requested =>
	Option.match(Keyed.requestFor(model.serviceNamespaces, serviceNamespacesKey(context), "Load"), {
		onNone: () => ({ model, commands: [] }),
		onSome: (serviceNamespaces) => ({
			model: { ...model, serviceNamespaces },
			commands: [FetchServiceNamespaces({ key: serviceNamespaces.key })],
		}),
	})

/** The Uptime tab reads the monitors, and the namespaces they group by, only while it is open. */
const requestMonitors = (model: Model, context: PageContext, mode: Keyed.ReadMode): Requested => {
	if (model.tab !== "uptime") return { model, commands: [] }
	const namespaces = requestServiceNamespaces(model, context)
	return Option.match(Keyed.requestFor(namespaces.model.monitors, monitorsKey(context), mode), {
		onNone: () => namespaces,
		onSome: (monitors) => ({
			model: { ...namespaces.model, monitors },
			commands: [...namespaces.commands, FetchHubMonitors({ key: monitors.key })],
		}),
	})
}

const slosKey = (context: PageContext) =>
	requestKey(context.orgId, "slos.listWithStatus", { query: { limit: SLO_LIST_LIMIT } })

/** The SLOs tab reads the SLOs and their statuses only while it is open. */
const requestSlos = (model: Model, context: PageContext, mode: Keyed.ReadMode): Requested => {
	if (model.tab !== "slos") return { model, commands: [] }
	return Option.match(Keyed.requestFor(model.slos, slosKey(context), mode), {
		onNone: () => ({ model, commands: [] }),
		onSome: (slos) => ({ model: { ...model, slos }, commands: [FetchHubSlos({ key: slos.key })] }),
	})
}

const chainsKey = (context: PageContext) =>
	requestKey(context.orgId, "escalationChains.list", { query: { limit: CHAIN_LIST_LIMIT } })

/** The Routing tab reads the escalation chains, and the On-call tab to name the ones paging a schedule. */
const requestChains = (model: Model, context: PageContext, mode: Keyed.ReadMode): Requested => {
	const tab = model.tab
	if (tab !== "routing" && tab !== "on-call") return { model, commands: [] }
	return Option.match(Keyed.requestFor(model.chains, chainsKey(context), mode), {
		onNone: () => ({ model, commands: [] }),
		onSome: (chains) => ({
			model: { ...model, chains },
			commands: [FetchHubChains({ key: chains.key })],
		}),
	})
}

const schedulesKey = (context: PageContext) =>
	requestKey(context.orgId, "oncallSchedules.list", { query: { limit: SCHEDULE_LIST_LIMIT } })

/** Every tab reads the schedules: the inbox strip, the On-call tab and the chain dialog's targets. */
const requestSchedules = (model: Model, context: PageContext, mode: Keyed.ReadMode): Requested =>
	Option.match(Keyed.requestFor(model.schedules, schedulesKey(context), mode), {
		onNone: () => ({ model, commands: [] }),
		onSome: (schedules) => ({
			model: { ...model, schedules },
			commands: [FetchHubSchedules({ key: schedules.key })],
		}),
	})

/** Re-read at most every 5 minutes, and at once when a shift the list shows has handed off. */
const SCHEDULES_MAX_AGE_MS = 5 * 60_000

const schedulesOf = (model: Model): ReadonlyArray<V2OnCallSchedule> =>
	Option.getOrElse(AsyncData.getData(model.schedules.data), () => [])

const isSchedulesStale = (model: Model, nowMs: number): boolean => {
	const readAt = model.schedules.updatedAtMs
	// A failed refresh keeps the last list (`Stale`), which still ages and hands off.
	if (readAt === undefined || Option.isNone(AsyncData.getData(model.schedules.data))) return false
	// A re-read asked since the last answer (failing, or in flight) waits the max age, not every tick.
	const askedAt = model.schedulesAskedAtMs
	if (askedAt !== null && askedAt > readAt && nowMs - askedAt < SCHEDULES_MAX_AGE_MS) return false
	return (
		nowMs - readAt >= SCHEDULES_MAX_AGE_MS ||
		Array.some(schedulesOf(model), (schedule) => Option.exists(handoffMs(schedule), (at) => at <= nowMs))
	)
}

/** The clock ticked: the overview's derivation moves, and stale schedules are read again. */
const clockRead = (model: Model, context: PageContext, nowMs: number): Return => {
	const sheet = followSilenceSheet({ ...model, nowMs }, context)
	if (!isSchedulesStale(sheet.model, nowMs)) return sheet
	const step = requestSchedules({ ...sheet.model, schedulesAskedAtMs: nowMs }, context, "Refresh")
	return { model: step.model, commands: [...sheet.commands, ...step.commands] }
}

const refreshDeliveries = (model: Model, context: PageContext) => {
	const overview = requestDeliveries(model, context, "Refresh")
	const routing = requestRoutingDeliveries(overview.model, context, "Refresh")
	return { model: routing.model, commands: [...overview.commands, ...routing.commands] }
}

/** Members are read once, on the first tab that names people: the inbox strip, On-call, Routing. */
const requestMembers = (model: Model): Requested => {
	const tab = model.tab
	return model.isMembersRequested || (tab !== "inbox" && tab !== "on-call" && tab !== "routing")
		? { model, commands: [] }
		: { model: { ...model, isMembersRequested: true }, commands: [FetchHubMembers()] }
}

export const init = (route: HubRoute, context: PageContext): Return => {
	const model: Model = {
		...fromRoute(route),
		nowMs: null,
		rules: null,
		states: null,
		incidents: null,
		destinations: null,
		deliveries: Keyed.idle(),
		routingDeliveries: Keyed.idle(),
		grants: [],
		rulesQuery: "",
		isShowingAllRules: false,
		togglingRuleId: null,
		hasToggleFailed: false,
		isLoadFailed: false,
		focusedIncidentId: null,
		testingDestinationIds: [],
		acknowledgingIncidentIds: [],
		deletingDestinationIds: [],
		confirmDeleteId: null,
		deleteDialog: Dialog.init(DELETE_DIALOG_ID, "alert-dialog"),
		brokenLogos: [],
		menus: {},
		destinationDialog: DestinationDialog.init("alerts-destination"),
		newRuleMenu: Menu.init(NEW_RULE_MENU_ID),
		monitors: Keyed.idle(),
		serviceNamespaces: Keyed.idle(),
		uptimeQuery: "",
		uptimeStatus: "all",
		uptimeKind: "all",
		togglingMonitorIds: [],
		deletingMonitorId: null,
		confirmDeleteMonitorId: null,
		deleteMonitorDialog: Dialog.init(DELETE_MONITOR_DIALOG_ID, "alert-dialog"),
		slos: Keyed.idle(),
		chains: Keyed.idle(),
		confirmDeleteChainId: null,
		deletingChainId: null,
		deleteChainError: null,
		isDeleteChainInUse: false,
		deleteChainDialog: Dialog.init(DELETE_CHAIN_DIALOG_ID, "alert-dialog"),
		schedules: Keyed.idle(),
		schedulesAskedAtMs: null,
		members: null,
		isMembersRequested: false,
		confirmDeleteScheduleId: null,
		deletingScheduleId: null,
		deleteScheduleError: null,
		deleteScheduleDialog: Dialog.init(DELETE_SCHEDULE_DIALOG_ID, "alert-dialog"),
		silences: Keyed.idle(),
		endingSilenceIds: [],
		silenceDialog: SilenceDialog.init("alerts-silence"),
		windows: Keyed.idle(),
		togglingWindowIds: [],
		deletingWindowId: null,
		confirmDeleteWindowId: null,
		deleteWindowDialog: Dialog.init(DELETE_WINDOW_DIALOG_ID, "alert-dialog"),
		windowDialog: WindowDialog.init(WINDOW_DIALOG_ID),
		// Outside the rollout there are no flows to read: none routes a rule.
		routingFlows: context.hasAlertFlows === true ? null : { _tag: "Loaded", flows: [] },
	}
	const deliveries = requestDeliveries(model, context, "Load")
	const routing = requestRoutingDeliveries(deliveries.model, context, "Load")
	const monitors = requestMonitors(routing.model, context, "Load")
	const silences = requestSilences(monitors.model, context, "Load")
	const windows = requestWindows(silences.model, context, "Load")
	const slos = requestSlos(windows.model, context, "Load")
	const chains = requestChains(slos.model, context, "Load")
	const schedules = requestSchedules(chains.model, context, "Load")
	const members = requestMembers(schedules.model)
	return {
		model: members.model,
		commands: [
			ReadHubClock(),
			...windows.commands,
			FetchHubSession({ orgId: context.orgId }),
			...members.commands,
			...schedules.commands,
			...deliveries.commands,
			...routing.commands,
			...monitors.commands,
			...silences.commands,
			...slos.commands,
			...chains.commands,
			...(context.hasAlertFlows === true ? [FetchHubRoutingFlows()] : []),
		],
	}
}

export const routeChanged = (model: Model, route: HubRoute, context: PageContext): Return => {
	const next = fromRoute(route)
	// Another tab or signal view is another row set: the Inbox focus starts over.
	const focusedIncidentId =
		next.tab === model.tab && next.search.signal === model.search.signal ? model.focusedIncidentId : null
	const sheet = followSilenceSheet({ ...model, ...next, focusedIncidentId }, context)
	const routing = requestRoutingDeliveries(sheet.model, context, "Load")
	const monitors = requestMonitors(routing.model, context, "Load")
	const silences = requestSilences(monitors.model, context, "Load")
	const windows = requestWindows(silences.model, context, "Load")
	const slos = requestSlos(windows.model, context, "Load")
	const chains = requestChains(slos.model, context, "Load")
	const schedules = requestSchedules(chains.model, context, "Load")
	const members = requestMembers(schedules.model)
	return {
		model: members.model,
		commands: [
			...routing.commands,
			...windows.commands,
			...monitors.commands,
			...silences.commands,
			...slos.commands,
			...chains.commands,
			...schedules.commands,
			...members.commands,
			...sheet.commands,
			ReadHubClock(),
		],
	}
}

export const ScrollFocusedRow = scrollFocusedRowCommand(
	"ScrollAlertsHubFocusedRow",
	Message.CompletedScrollFocusedRow,
)

/** The Inbox's list keys: Enter follows the focused incident's link. */
const pressedListKey = (model: Model, key: string): Return => {
	const ids = Array.map(inboxIncidentsOf(model), (incident) => incident.id)
	const action = listKeyAction(key, focusedIndexOf(ids, model.focusedIncidentId), ids.length)
	if (action._tag === "Focus") {
		const focusedIncidentId = action.index === null ? null : (ids[action.index] ?? null)
		return {
			model: { ...model, focusedIncidentId },
			commands: focusedIncidentId === null ? [] : [ScrollFocusedRow()],
		}
	}
	const id = action._tag === "Open" ? ids[action.index] : undefined
	return id === undefined
		? { model }
		: {
				model,
				outMessage: PageOutMessage.RequestedNavigation({ url: incidentHref(id), isReplace: false }),
			}
}

const navigate = (search: Model["search"], tab: Model["tab"]): PageOutMessage =>
	PageOutMessage.RequestedNavigation({ url: alertsHref(search, tab), isReplace: false })

const toast = (type: "success" | "error", title: string, description = ""): PageOutMessage =>
	PageOutMessage.RequestedToast({ type, title, description })

const errorToast = (title: string, failure: LoadFailure): PageOutMessage =>
	toast("error", title, failure.message)

const withoutId = <A extends string>(ids: ReadonlyArray<A>, id: A): ReadonlyArray<A> =>
	Array.filter(ids, (existing) => existing !== id)

const destinationById = (model: Model, id: AlertDestinationId) =>
	Option.flatMap(
		Array.findFirst(model.destinations ?? [], (row) => row.id === id),
		rowToAlertDestinationDocument,
	)

const toggleRule = (model: Model, ruleId: AlertRuleId, isEnabled: boolean): Return =>
	model.togglingRuleId !== null
		? { model }
		: { model: { ...model, togglingRuleId: ruleId }, commands: [ToggleRule({ ruleId, isEnabled })] }

const toggleDestination = (model: Model, destinationId: AlertDestinationId): Return =>
	Option.match(destinationById(model, destinationId), {
		onNone: () => ({ model }),
		onSome: (destination) => ({
			model,
			commands: [
				UpdateDestination({
					destinationId,
					payload: buildDestinationUpdateParamsV2({
						...destinationToFormState(destination),
						enabled: !destination.enabled,
					}),
				}),
			],
		}),
	})

const testDestination = (model: Model, destinationId: AlertDestinationId): Return =>
	model.testingDestinationIds.includes(destinationId)
		? { model }
		: {
				model: { ...model, testingDestinationIds: [...model.testingDestinationIds, destinationId] },
				commands: [TestDestination({ destinationId })],
			}

const confirmDelete = (model: Model): Return => {
	const id = model.confirmDeleteId
	return id === null || model.deletingDestinationIds.includes(id)
		? { model }
		: {
				model: { ...model, deletingDestinationIds: [...model.deletingDestinationIds, id] },
				commands: [DeleteDestination({ destinationId: id })],
			}
}

/** The dialog's outcome as the page reports it: toasts, and "Destination created" for a new one. */
const liftDestinationDialog = (model: Model, step: ReturnType<typeof DestinationDialog.update>): Return => ({
	model: { ...model, destinationDialog: step.model },
	commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotDestinationDialogMessage({ message }),
	),
	outMessage:
		step.outMessage === undefined
			? undefined
			: DestinationDialog.OutMessage.match(step.outMessage, {
					RequestedToast: ({ type, title, description }) => toast(type, title, description),
					CreatedDestination: () => toast("success", "Destination created"),
				}),
})

const chainsOf = (model: Model): ReadonlyArray<V2EscalationChain> =>
	Option.getOrElse(AsyncData.getData(model.chains.data), () => [])

/** A write changed the chains: read them again, and the schedules whose `chain_ids` name them. */
const refreshChains = (model: Model, context: PageContext): Return => {
	const chains = requestChains(model, context, "Supersede")
	const schedules = requestSchedules(chains.model, context, "Supersede")
	return { model: schedules.model, commands: [...chains.commands, ...schedules.commands] }
}

/** The names of the rules that start `chain` that this tab has loaded; the rest are counted, not named. */
export const chainRuleNames = (
	model: Pick<Model, "rules">,
	chain: V2EscalationChain,
): ReadonlyArray<string> =>
	Array.filterMap(chain.rule_ids, (id) =>
		Option.match(
			Array.findFirst(model.rules ?? [], (row) => row.id === id),
			{ onNone: () => Result.failVoid, onSome: (row) => Result.succeed(row.name) },
		),
	)

/** Why a delete was refused: the API's 409 names no rules, so they come from the chain's own list. */
// The cached chain can name no rules when one was attached after this tab read the list.
const inUseMessage = (model: Model, chainId: EscalationChainId): string => {
	const chain = Array.findFirst(chainsOf(model), (candidate) => candidate.id === chainId)
	const names = Option.match(chain, { onNone: () => [], onSome: (c) => chainRuleNames(model, c) })
	const total = Math.max(
		Option.match(chain, { onNone: () => 0, onSome: (c) => c.rule_ids.length }),
		names.length,
	)
	const others = total - names.length
	const tiers = total > 1 ? "their severity tiers" : "its severity tiers"
	// No count when the cached chain names none: one rule is the usual blocker, not several.
	if (names.length === 0) {
		return total > 1
			? `Alert rules still start this chain. Remove it from ${tiers} first.`
			: "An alert rule still starts this chain. Remove it from its severity tiers first."
	}
	const listed = others === 0 ? Array.join(names, ", ") : `${Array.join(names, ", ")} and ${others} more`
	return `Still used by ${listed}. Remove it from ${tiers} first.`
}

const updateDeleteChainDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => {
	const isClosed = step.outMessage?._tag === "Closed"
	return {
		model: {
			...model,
			deleteChainDialog: step.model,
			confirmDeleteChainId: isClosed ? null : model.confirmDeleteChainId,
			deleteChainError: isClosed ? null : model.deleteChainError,
			isDeleteChainInUse: isClosed ? false : model.isDeleteChainInUse,
		},
		commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
			Message.GotDeleteChainDialogMessage({ message }),
		),
	}
}

const pickedChainAction = (model: Model, rawId: string, value: string): Return =>
	Option.match(
		Array.findFirst(chainsOf(model), (chain) => chain.id === rawId),
		{
			onNone: () => ({ model }),
			onSome: (chain): Return =>
				value === "delete"
					? updateDeleteChainDialog(
							{
								...model,
								confirmDeleteChainId: chain.id,
								deleteChainError: null,
								isDeleteChainInUse: false,
							},
							Dialog.open(model.deleteChainDialog),
						)
					: {
							model,
							outMessage: PageOutMessage.RequestedNavigation({
								url: chainHref(chain.id),
								isReplace: false,
							}),
						},
		},
	)

const confirmDeleteChain = (model: Model): Return => {
	const id = model.confirmDeleteChainId
	return id === null || model.deletingChainId !== null
		? { model }
		: {
				model: { ...model, deletingChainId: id, deleteChainError: null, isDeleteChainInUse: false },
				commands: [DeleteChain({ chainId: id })],
			}
}

const deletedChain = (
	model: Model,
	context: PageContext,
	chainId: EscalationChainId,
	result: Result.Result<void, LoadFailure>,
): Return => {
	const settled = { ...model, deletingChainId: null }
	return Result.match(result, {
		onSuccess: (): Return => {
			const closed = updateDeleteChainDialog(settled, Dialog.close(settled.deleteChainDialog))
			const refreshed = refreshChains(closed.model, context)
			return {
				model: refreshed.model,
				commands: [...(closed.commands ?? []), ...(refreshed.commands ?? [])],
				outMessage: toast("success", "Escalation chain deleted"),
			}
		},
		// The dialog stays open on a refusal, saying which rules hold the chain. The chains are read
		// again, so a retry names a rule attached since the tab opened.
		onFailure: (failure): Return =>
			failure.code === CHAIN_IN_USE_CODE
				? refreshChains(
						{
							...settled,
							deleteChainError: inUseMessage(settled, chainId),
							isDeleteChainInUse: true,
						},
						context,
					)
				: { model: { ...settled, deleteChainError: failure.message } },
	})
}

const refreshSchedules = (model: Model, context: PageContext): Return => {
	const step = requestSchedules(model, context, "Supersede")
	return { model: step.model, commands: step.commands }
}

/** The chains that page a schedule, by name, for the in-use refusal. */
const scheduleChainNames = (model: Model, schedule: V2OnCallSchedule): ReadonlyArray<string> =>
	Array.flatMap(schedule.chain_ids, (id) =>
		Option.toArray(
			Option.map(
				Array.findFirst(chainsOf(model), (chain) => chain.id === id),
				(chain) => chain.name,
			),
		),
	)

const scheduleInUseMessage = (model: Model, scheduleId: OnCallScheduleId): string => {
	const names = Option.match(
		Array.findFirst(schedulesOf(model), (schedule) => schedule.id === scheduleId),
		{ onNone: () => [], onSome: (schedule) => scheduleChainNames(model, schedule) },
	)
	return names.length === 0
		? "An escalation chain still pages this schedule. Remove it from the chain first."
		: `Still paged by ${Array.join(names, ", ")}. Remove it from those chains first.`
}

const updateDeleteScheduleDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => {
	const isClosed = step.outMessage?._tag === "Closed"
	return {
		model: {
			...model,
			deleteScheduleDialog: step.model,
			confirmDeleteScheduleId: isClosed ? null : model.confirmDeleteScheduleId,
			deleteScheduleError: isClosed ? null : model.deleteScheduleError,
		},
		commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
			Message.GotDeleteScheduleDialogMessage({ message }),
		),
	}
}

const pickedScheduleAction = (model: Model, rawId: string, value: string): Return =>
	Option.match(
		Array.findFirst(schedulesOf(model), (schedule) => schedule.id === rawId),
		{
			onNone: () => ({ model }),
			onSome: (schedule): Return =>
				value === "delete"
					? updateDeleteScheduleDialog(
							{ ...model, confirmDeleteScheduleId: schedule.id, deleteScheduleError: null },
							Dialog.open(model.deleteScheduleDialog),
						)
					: {
							model,
							outMessage: PageOutMessage.RequestedNavigation({
								url: editScheduleHref(schedule.id),
								isReplace: false,
							}),
						},
		},
	)

const confirmDeleteSchedule = (model: Model): Return => {
	const id = model.confirmDeleteScheduleId
	return id === null || model.deletingScheduleId !== null
		? { model }
		: {
				model: { ...model, deletingScheduleId: id, deleteScheduleError: null },
				commands: [DeleteSchedule({ scheduleId: id })],
			}
}

const deletedSchedule = (
	model: Model,
	context: PageContext,
	scheduleId: OnCallScheduleId,
	result: Result.Result<void, LoadFailure>,
): Return => {
	const settled = { ...model, deletingScheduleId: null }
	return Result.match(result, {
		onSuccess: (): Return => {
			const closed = updateDeleteScheduleDialog(settled, Dialog.close(settled.deleteScheduleDialog))
			const refreshed = refreshSchedules(closed.model, context)
			return {
				model: refreshed.model,
				commands: [...(closed.commands ?? []), ...(refreshed.commands ?? [])],
				outMessage: toast("success", "Schedule deleted"),
			}
		},
		onFailure: (failure): Return => ({
			model: {
				...settled,
				deleteScheduleError:
					failure.code === SCHEDULE_IN_USE_CODE
						? scheduleInUseMessage(settled, scheduleId)
						: failure.message,
			},
		}),
	})
}

/** `?sheet=silence`: the new-silence side panel. */
export const SILENCE_SHEET = "silence"

const hubHref = (model: Model): string => alertsHref(model.search, model.tab)

const silenceCommands = (step: ReturnType<typeof SilenceDialog.update>): Commands =>
	FoldkitCommand.mapMessages(step.commands ?? [], (message) => Message.GotSilenceDialogMessage({ message }))

/**
 * Opens or closes the silence panel to match `?sheet=` (a link, Back, or "New silence"). It opens on
 * the Silences section once the clock is read, as the form checks its end against it, and only for
 * a viewer who may save.
 */
const followSilenceSheet = (model: Model, context: PageContext): Requested => {
	const sheet = model.search.sheet
	const isInUrl = sheet === SILENCE_SHEET && model.tab === "silences"
	// A `?sheet=` nothing here opens (another section's panel, a made-up id) is replaced away.
	if (sheet !== undefined && !isInUrl) {
		const dropped = followSilenceSheet(
			{ ...model, search: { ...model.search, sheet: undefined } },
			context,
		)
		return {
			model: dropped.model,
			commands: [...dropped.commands, DismissHubSheet({ href: hubHref(model), id: sheet })],
		}
	}
	const isOpen = model.silenceDialog.dialog.isOpen
	if (isInUrl && !isOpen && model.nowMs !== null && canManageAlerts(model)) {
		const step = SilenceDialog.openNew(model.silenceDialog, context.timeZone, model.nowMs)
		return { model: { ...model, silenceDialog: step.model }, commands: silenceCommands(step) }
	}
	if (!isInUrl && isOpen) {
		const step = SilenceDialog.close(model.silenceDialog)
		return { model: { ...model, silenceDialog: step.model }, commands: silenceCommands(step) }
	}
	return { model, commands: [] }
}

/** The grants are in: a viewer who can't silence loses a linked panel's `?sheet=`, replaced away. */
const grantsLoaded = (model: Model, context: PageContext): Requested =>
	model.search.sheet === SILENCE_SHEET && !canManageAlerts(model)
		? {
				model: { ...model, search: { ...model.search, sheet: undefined } },
				commands: [DismissHubSheet({ href: hubHref(model), id: SILENCE_SHEET })],
			}
		: followSilenceSheet(model, context)

const liftSilenceDialog = (
	model: Model,
	context: PageContext,
	step: ReturnType<typeof SilenceDialog.update>,
): Return => {
	// The panel closed itself (Cancel, Escape, a save): its `?sheet=` goes now, in the model too, so a
	// clock tick before the URL change lands can't reopen it.
	const hasClosed =
		model.silenceDialog.dialog.isOpen && !step.model.dialog.isOpen && model.search.sheet === SILENCE_SHEET
	const next = {
		...model,
		silenceDialog: step.model,
		search: hasClosed ? { ...model.search, sheet: undefined } : model.search,
	}
	const commands = [
		...silenceCommands(step),
		...(hasClosed ? [DismissHubSheet({ href: hubHref(model), id: SILENCE_SHEET })] : []),
	]
	if (step.outMessage === undefined) return { model: next, commands }
	return SilenceDialog.OutMessage.match(step.outMessage, {
		RequestedToast: ({ type, title, description }) => ({
			model: next,
			commands,
			outMessage: toast(type, title, description),
		}),
		CreatedSilence: () => {
			const refreshed = refreshSilences(next, context)
			return {
				model: refreshed.model,
				commands: [...commands, ...(refreshed.commands ?? [])],
				outMessage: toast("success", "Alerts silenced"),
			}
		},
	})
}

const endSilence = (model: Model, silenceId: AlertSilenceId): Return =>
	model.endingSilenceIds.includes(silenceId)
		? { model }
		: {
				model: { ...model, endingSilenceIds: [...model.endingSilenceIds, silenceId] },
				commands: [EndHubSilence({ silenceId })],
			}

const windowsOf = (model: Model): ReadonlyArray<V2AlertMaintenanceWindow> =>
	Option.getOrElse(AsyncData.getData(model.windows.data), () => [])

const liftWindowDialog = (
	model: Model,
	context: PageContext,
	step: ReturnType<typeof WindowDialog.update>,
): Return => {
	const next = { ...model, windowDialog: step.model }
	const commands = FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotWindowDialogMessage({ message }),
	)
	if (step.outMessage === undefined) return { model: next, commands }
	const refreshed = refreshWindows(next, context)
	return {
		model: refreshed.model,
		commands: [...commands, ...(refreshed.commands ?? [])],
		outMessage: toast(
			"success",
			step.outMessage.isNew ? "Maintenance window created" : "Maintenance window saved",
		),
	}
}

const toggleWindow = (model: Model, windowId: AlertMaintenanceWindowId): Return =>
	Option.match(
		Array.findFirst(windowsOf(model), (window) => window.id === windowId),
		{
			onNone: () => ({ model }),
			onSome: (window): Return =>
				model.togglingWindowIds.includes(windowId)
					? { model }
					: {
							model: { ...model, togglingWindowIds: [...model.togglingWindowIds, windowId] },
							commands: [ToggleWindow({ windowId, enabled: !window.enabled })],
						},
		},
	)

const updateDeleteWindowDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: {
		...model,
		deleteWindowDialog: step.model,
		confirmDeleteWindowId: step.outMessage?._tag === "Closed" ? null : model.confirmDeleteWindowId,
	},
	commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotDeleteWindowDialogMessage({ message }),
	),
})

const pickedWindowAction = (model: Model, context: PageContext, rawId: string, value: string): Return =>
	Option.match(
		Array.findFirst(windowsOf(model), (window) => window.id === rawId),
		{
			onNone: () => ({ model }),
			onSome: (window): Return =>
				value === "delete"
					? updateDeleteWindowDialog(
							{ ...model, confirmDeleteWindowId: window.id },
							Dialog.open(model.deleteWindowDialog),
						)
					: liftWindowDialog(
							model,
							context,
							WindowDialog.openEdit(
								model.windowDialog,
								window,
								model.nowMs ?? 0,
								context.timeZone,
							),
						),
		},
	)

const confirmDeleteWindow = (model: Model): Return => {
	const id = model.confirmDeleteWindowId
	return id === null || model.deletingWindowId !== null
		? { model }
		: { model: { ...model, deletingWindowId: id }, commands: [DeleteWindow({ windowId: id })] }
}

const deletedWindow = (
	model: Model,
	context: PageContext,
	result: Result.Result<void, LoadFailure>,
): Return => {
	const settled = { ...model, deletingWindowId: null }
	return Result.match(result, {
		onSuccess: (): Return => {
			const closed = updateDeleteWindowDialog(settled, Dialog.close(settled.deleteWindowDialog))
			const refreshed = refreshWindows(closed.model, context)
			return {
				model: refreshed.model,
				commands: [...(closed.commands ?? []), ...(refreshed.commands ?? [])],
				outMessage: toast("success", "Maintenance window deleted"),
			}
		},
		onFailure: (failure): Return => ({
			model: settled,
			outMessage: errorToast("Couldn't delete the maintenance window", failure),
		}),
	})
}

/**
 * Row menu ids carry what they act on: `rule:<id>@<tag group>` (a rule is listed under each of
 * its tags) or `destination:<id>`.
 */
export const ruleMenuId = (ruleId: AlertRuleId, groupKey: string) => `rule:${ruleId}@${groupKey}`
export const destinationMenuId = (destinationId: AlertDestinationId) => `destination:${destinationId}`
export const monitorMenuId = (monitorId: UptimeMonitorId) => `monitor:${monitorId}`
export const chainMenuId = (chainId: EscalationChainId) => `chain:${chainId}`
export const scheduleMenuId = (scheduleId: OnCallScheduleId) => `schedule:${scheduleId}`
export const windowMenuId = (windowId: AlertMaintenanceWindowId) => `window:${windowId}`

const monitorsOf = (model: Model) => Option.getOrElse(AsyncData.getData(model.monitors.data), () => [])

const toggleMonitor = (model: Model, monitorId: UptimeMonitorId, enabled: boolean): Return =>
	model.togglingMonitorIds.includes(monitorId)
		? { model }
		: {
				model: { ...model, togglingMonitorIds: [...model.togglingMonitorIds, monitorId] },
				commands: [ToggleMonitor({ monitorId, enabled })],
			}

const updateDeleteMonitorDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: {
		...model,
		deleteMonitorDialog: step.model,
		confirmDeleteMonitorId: step.outMessage?._tag === "Closed" ? null : model.confirmDeleteMonitorId,
	},
	commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotDeleteMonitorDialogMessage({ message }),
	),
})

const pickedMonitorAction = (model: Model, rawId: string, value: string): Return =>
	Option.match(
		Array.findFirst(monitorsOf(model), (monitor) => monitor.id === rawId),
		{
			onNone: () => ({ model }),
			onSome: (monitor): Return => {
				switch (value) {
					case "toggle":
						return toggleMonitor(model, monitor.id, !monitor.enabled)
					case "edit":
						return {
							model,
							outMessage: PageOutMessage.RequestedNavigation({
								url: editMonitorHref(monitor.id),
								isReplace: false,
							}),
						}
					default:
						return updateDeleteMonitorDialog(
							{ ...model, confirmDeleteMonitorId: monitor.id },
							Dialog.open(model.deleteMonitorDialog),
						)
				}
			},
		},
	)

const confirmDeleteMonitor = (model: Model): Return => {
	const id = model.confirmDeleteMonitorId
	return id === null || model.deletingMonitorId !== null
		? { model }
		: { model: { ...model, deletingMonitorId: id }, commands: [DeleteMonitor({ monitorId: id })] }
}

const refreshMonitors = (model: Model, context: PageContext): Return => {
	const step = requestMonitors(model, context, "Supersede")
	return { model: step.model, commands: step.commands }
}

/** "New rule" chevron: the telemetry rule editor, the uptime check form or the SLO form. */
const updateNewRuleMenu = (model: Model, message: Menu.Message): Return => {
	const result = Menu.update(model.newRuleMenu, message)
	const commands = FoldkitCommand.mapMessages(result.commands ?? [], (child) =>
		Message.GotNewRuleMenuMessage({ message: child }),
	)
	const next = { ...model, newRuleMenu: result.model }
	if (result.outMessage?._tag !== "SelectedItem") return { model: next, commands }
	const serviceName = model.search.serviceName
	const url =
		result.outMessage.value === "uptime"
			? newMonitorHref({ serviceName })
			: result.outMessage.value === "slo"
				? newSloHref({ serviceName })
				: result.outMessage.value === "anomaly"
					? createHref({ serviceName, template: "anomaly" })
					: createHref({ serviceName })
	return {
		model: next,
		commands,
		outMessage: PageOutMessage.RequestedNavigation({ url, isReplace: false }),
	}
}

const pickedFromMenu = (model: Model, context: PageContext, menuId: string, value: string): Return => {
	const [kind, ...rest] = Str.split(":")(menuId)
	const target = Array.join(rest, ":")
	if (kind === "monitor") return pickedMonitorAction(model, target, value)
	if (kind === "chain") return pickedChainAction(model, target, value)
	if (kind === "schedule") return pickedScheduleAction(model, target, value)
	if (kind === "window") return pickedWindowAction(model, context, target, value)
	if (kind === "rule") {
		const id = Str.split("@")(target)[0]
		const rule = Option.flatMap(
			Array.findFirst(model.rules ?? [], (row) => row.id === id),
			(row) => rowToAlertRuleDocument(row, new Map()),
		)
		return Option.match(rule, {
			onNone: () => ({ model }),
			onSome: (row) =>
				// The default anomaly rule stays on; its menu offers no toggle, and a stale pick does nothing.
				value === "toggle" && isDefaultAnomalyRule(row)
					? { model }
					: value === "open"
						? {
								model,
								outMessage: PageOutMessage.RequestedNavigation({
									url: ruleHref(row.id),
									isReplace: false,
								}),
							}
						: toggleRule(model, row.id, !row.enabled),
		})
	}
	return Option.match(
		Option.flatMap(
			Array.findFirst(model.destinations ?? [], (row) => row.id === target),
			rowToAlertDestinationDocument,
		),
		{
			onNone: () => ({ model }),
			onSome: (row) =>
				value === "delete"
					? updateDeleteDialog(
							{ ...model, confirmDeleteId: row.id },
							Dialog.open(model.deleteDialog),
						)
					: liftDestinationDialog(model, DestinationDialog.openEdit(model.destinationDialog, row)),
		},
	)
}

const updateMenu = (model: Model, context: PageContext, menuId: string, message: Menu.Message): Return => {
	const result = Menu.update(model.menus[menuId] ?? Menu.init(menuId), message)
	const next: Model = { ...model, menus: { ...model.menus, [menuId]: result.model } }
	const commands = FoldkitCommand.mapMessages(result.commands ?? [], (child) =>
		Message.GotRowMenuMessage({ menuId, message: child }),
	)
	const picked = Option.flatMap(Option.fromNullishOr(result.outMessage), (out) =>
		out._tag === "SelectedItem" ? Option.some(out.value) : Option.none(),
	)
	return Option.match(picked, {
		onNone: () => ({ model: next, commands }),
		onSome: (value) => {
			const after = pickedFromMenu(next, context, menuId, value)
			return { ...after, commands: [...commands, ...(after.commands ?? [])] }
		},
	})
}

const statusToggled = (model: Model, bucket: RuleBucket): Return => ({
	model,
	outMessage: navigate(
		{ ...model.search, status: resolveStatus(model.search.status) === bucket ? undefined : bucket },
		model.tab,
	),
})

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedFetchHubRoutingFlows: ({ flows }) => ({ model: { ...model, routingFlows: flows } }),
		ClickedRetryHubRoutingFlows: () => ({
			model: { ...model, routingFlows: null },
			commands: [FetchHubRoutingFlows()],
		}),
		ReadClock: ({ nowMs }) => clockRead(model, context, nowMs),
		// A resend can carry fresh copies of unchanged rows (the live collection rebuilds them):
		// unchanged rows keep their objects, so derivations and row views keyed on them are reused.
		UpdatedRules: ({ orgId, rows }) =>
			orgId === context.orgId
				? { model: { ...model, rules: reuseUnchangedRows(model.rules, rows, (row) => row.id) } }
				: { model },
		UpdatedRuleStates: ({ orgId, rows }) =>
			orgId === context.orgId
				? {
						model: {
							...model,
							states: reuseUnchangedRows(
								model.states,
								rows,
								(row) => `${row.rule_id}\u0000${row.group_key}`,
							),
						},
					}
				: { model },
		UpdatedIncidents: ({ orgId, rows }) =>
			orgId === context.orgId
				? {
						model: {
							...model,
							incidents: reuseUnchangedRows(model.incidents, rows, (row) => row.id),
						},
					}
				: { model },
		FailedLoadAlerts: ({ orgId }) =>
			orgId === context.orgId && (model.rules === null || model.incidents === null)
				? { model: { ...model, isLoadFailed: true } }
				: { model },
		// A stopped shape syncs again only on fresh collections.
		PressedListKey: ({ key }) => pressedListKey(model, key),
		CompletedScrollFocusedRow: () => ({ model }),
		ClickedRetryLoad: () => ({
			model: { ...model, isLoadFailed: false },
			outMessage: PageOutMessage.RequestedReconnectOrgCollections(),
		}),
		UpdatedDestinations: ({ orgId, rows }) =>
			orgId === context.orgId ? { model: { ...model, destinations: rows } } : { model },
		CompletedFetchDeliveries: ({ key, result }) => ({
			model: { ...model, deliveries: Keyed.accept(model.deliveries, key, result) },
		}),
		CompletedFetchRoutingDeliveries: ({ key, result }) => ({
			model: { ...model, routingDeliveries: Keyed.accept(model.routingDeliveries, key, result) },
		}),
		CompletedFetchSession: (answer) =>
			answer.orgId === context.orgId
				? grantsLoaded(acceptGrants(model, context.orgId, answer), context)
				: { model },
		ChangedRulesQuery: ({ value }) => ({ model: { ...model, rulesQuery: value } }),
		ClickedStatusFilter: ({ bucket }) => statusToggled(model, bucket),
		ClickedClearRuleFilters: () => ({
			model: { ...model, rulesQuery: "" },
			outMessage: navigate({ ...model.search, status: undefined }, model.tab),
		}),
		ClickedInboxSignal: ({ signal }) => ({
			model,
			// The status and service belong to the signal view: plain Inbox drops them.
			outMessage:
				signal === null
					? navigate(
							{
								...model.search,
								signal: undefined,
								anomalyStatus: undefined,
								serviceName: undefined,
							},
							model.tab,
						)
					: navigate({ ...model.search, signal, anomalyStatus: undefined }, "inbox"),
		}),
		ClickedIncidentStatus: ({ status }) => ({
			model,
			outMessage: navigate(
				{ ...model.search, anomalyStatus: status === "open" ? undefined : status },
				model.tab,
			),
		}),
		ClickedClearInboxService: () => ({
			model,
			outMessage: navigate({ ...model.search, serviceName: undefined }, model.tab),
		}),
		ClickedShowAllRules: () => ({ model: { ...model, isShowingAllRules: true } }),
		ClickedToggleRule: ({ ruleId, isEnabled }) => toggleRule(model, ruleId, isEnabled),
		CompletedToggleRule: ({ result }) => ({
			model: { ...model, togglingRuleId: null, hasToggleFailed: Result.isFailure(result) },
		}),
		ClickedAcknowledgeIncident: ({ incidentId, acknowledged }) =>
			model.acknowledgingIncidentIds.includes(incidentId)
				? { model }
				: {
						model: {
							...model,
							acknowledgingIncidentIds: [...model.acknowledgingIncidentIds, incidentId],
						},
						commands: [AcknowledgeIncident({ incidentId, acknowledged })],
					},
		CompletedAcknowledgeIncident: ({ incidentId, acknowledged, result }) => {
			const settled = {
				...model,
				acknowledgingIncidentIds: withoutId(model.acknowledgingIncidentIds, incidentId),
			}
			return Result.match(result, {
				onSuccess: (incident) => ({
					model: {
						...settled,
						incidents:
							settled.incidents === null
								? null
								: withAcknowledgement(settled.incidents, incident),
					},
					commands: acknowledged ? [TrackAcknowledged()] : [],
				}),
				onFailure: (failure) => ({
					model: settled,
					outMessage: errorToast(
						acknowledged
							? "Couldn't acknowledge the incident"
							: "Couldn't unacknowledge the incident",
						failure,
					),
				}),
			})
		},
		CompletedTrackAcknowledged: () => ({ model }),
		ClickedToggleDestination: ({ destinationId }) => toggleDestination(model, destinationId),
		CompletedUpdateDestination: ({ result }) =>
			Result.match(result, {
				onSuccess: () => ({ model }),
				onFailure: (failure) => ({
					model,
					outMessage: errorToast("Couldn't update destination", failure),
				}),
			}),
		ClickedTestDestination: ({ destinationId }) => testDestination(model, destinationId),
		CompletedTestDestination: ({ destinationId, result }) => {
			const settled = {
				...model,
				testingDestinationIds: withoutId(model.testingDestinationIds, destinationId),
			}
			// The test lands in the delivery log.
			const refreshed = refreshDeliveries(settled, context)
			return {
				model: refreshed.model,
				commands: refreshed.commands,
				outMessage: Result.match(result, {
					onSuccess: (outcome) => toast(outcome.success ? "success" : "error", outcome.message),
					onFailure: (failure) =>
						toast("error", "Couldn't send test notification", testSendFailureMessage(failure)),
				}),
			}
		},
		ClickedConfirmDeleteDestination: () => confirmDelete(model),
		GotDeleteDialogMessage: ({ message: child }) =>
			model.confirmDeleteId !== null &&
			model.deletingDestinationIds.includes(model.confirmDeleteId) &&
			Dialog.isDismissal(child)
				? { model }
				: updateDeleteDialog(model, Dialog.update(model.deleteDialog, child)),
		FailedLoadProviderLogo: ({ type }) =>
			model.brokenLogos.includes(type)
				? { model }
				: { model: { ...model, brokenLogos: [...model.brokenLogos, type] } },
		CompletedDeleteDestination: ({ destinationId, result }) => {
			const settled = {
				...model,
				deletingDestinationIds: withoutId(model.deletingDestinationIds, destinationId),
			}
			return Result.match(result, {
				onSuccess: () => ({
					...updateDeleteDialog(settled, Dialog.close(settled.deleteDialog)),
					outMessage: toast("success", "Destination deleted"),
				}),
				onFailure: (failure) => ({
					model: settled,
					outMessage: errorToast("Couldn't delete destination", failure),
				}),
			})
		},
		ClickedNewDestination: () =>
			liftDestinationDialog(model, DestinationDialog.openNew(model.destinationDialog)),
		GotDestinationDialogMessage: ({ message: child }) =>
			liftDestinationDialog(model, DestinationDialog.update(model.destinationDialog, child)),
		GotRowMenuMessage: ({ menuId, message: child }) => updateMenu(model, context, menuId, child),
		GotNewRuleMenuMessage: ({ message: child }) => updateNewRuleMenu(model, child),
		CompletedFetchMonitors: ({ key, result }) => ({
			model: { ...model, monitors: Keyed.accept(model.monitors, key, result) },
		}),
		ClickedRetryMonitors: () => refreshMonitors(model, context),
		CompletedFetchServiceNamespaces: ({ key, result }) => ({
			model: { ...model, serviceNamespaces: Keyed.accept(model.serviceNamespaces, key, result) },
		}),
		ChangedUptimeQuery: ({ value }) => ({ model: { ...model, uptimeQuery: value } }),
		ClickedUptimeStatus: ({ filter }) => ({ model: { ...model, uptimeStatus: filter } }),
		ChangedUptimeKind: ({ kind }) => ({ model: { ...model, uptimeKind: kind } }),
		ClickedClearUptimeFilters: () => ({
			model: { ...model, uptimeQuery: "", uptimeStatus: "all", uptimeKind: "all" },
		}),
		CompletedFetchSlos: ({ key, result }) => ({
			model: { ...model, slos: Keyed.accept(model.slos, key, result) },
		}),
		CompletedFetchChains: ({ key, result }) => {
			const next = { ...model, chains: Keyed.accept(model.chains, key, result) }
			const refusedId = next.confirmDeleteChainId
			// A refusal's message is rebuilt from the chains read after it, naming who holds it now.
			return {
				model:
					next.isDeleteChainInUse && refusedId !== null
						? { ...next, deleteChainError: inUseMessage(next, refusedId) }
						: next,
			}
		},
		ClickedRetryChains: () => refreshChains(model, context),
		ClickedConfirmDeleteChain: () => confirmDeleteChain(model),
		CompletedDeleteChain: ({ chainId, result }) => deletedChain(model, context, chainId, result),
		GotDeleteChainDialogMessage: ({ message: child }) =>
			model.deletingChainId !== null && Dialog.isDismissal(child)
				? { model }
				: updateDeleteChainDialog(model, Dialog.update(model.deleteChainDialog, child)),
		CompletedFetchSchedules: ({ key, readAtMs, result }) => ({
			model: { ...model, schedules: Keyed.accept(model.schedules, key, result, readAtMs) },
		}),
		ClickedRetrySchedules: () => refreshSchedules(model, context),
		// Without members the names read "Member"; the schedules themselves still show.
		CompletedFetchMembers: ({ result }) =>
			Result.match(result, {
				onSuccess: (members) => ({ model: { ...model, members } }),
				// A failed read is asked again on the next tab or route change.
				onFailure: () => ({ model: { ...model, isMembersRequested: false } }),
			}),
		ClickedConfirmDeleteSchedule: () => confirmDeleteSchedule(model),
		CompletedDeleteSchedule: ({ scheduleId, result }) =>
			deletedSchedule(model, context, scheduleId, result),
		GotDeleteScheduleDialogMessage: ({ message: child }) =>
			model.deletingScheduleId !== null && Dialog.isDismissal(child)
				? { model }
				: updateDeleteScheduleDialog(model, Dialog.update(model.deleteScheduleDialog, child)),
		ClickedRetrySlos: () => {
			const step = requestSlos(model, context, "Supersede")
			return { model: step.model, commands: step.commands }
		},
		CompletedToggleMonitor: ({ monitorId, result }) => {
			const settled = {
				...model,
				togglingMonitorIds: Array.filter(model.togglingMonitorIds, (id) => id !== monitorId),
			}
			return Result.match(result, {
				onSuccess: (monitor): Return => ({
					...refreshMonitors(settled, context),
					outMessage: toast("success", monitor.enabled ? "Monitor resumed" : "Monitor paused"),
				}),
				onFailure: (failure): Return => ({
					model: settled,
					outMessage: errorToast("Couldn't update the monitor", failure),
				}),
			})
		},
		// Rows are placed by the clock: read it again once the list lands, so a silence created or
		// ended a moment ago is in its section now, not at the next 30-second tick.
		CompletedFetchSilences: ({ key, result }) => ({
			model: { ...model, silences: Keyed.accept(model.silences, key, result) },
			commands: [ReadHubClock()],
		}),
		ClickedRetrySilences: () => refreshSilences(model, context),
		ClickedNewSilence: () =>
			model.search.sheet === SILENCE_SHEET
				? { model }
				: { model, commands: [PushHubSheet({ href: hubHref(model), id: SILENCE_SHEET })] },
		GotSilenceDialogMessage: ({ message: child }) =>
			liftSilenceDialog(model, context, SilenceDialog.update(model.silenceDialog, child)),
		ClickedEndSilence: ({ silenceId }) => endSilence(model, silenceId),
		CompletedEndSilence: ({ silenceId, result }) => {
			const settled = { ...model, endingSilenceIds: withoutId(model.endingSilenceIds, silenceId) }
			return Result.match(result, {
				// A scheduled silence comes back cancelled: its window collapses to one instant.
				onSuccess: (ended): Return => ({
					...refreshSilences(settled, context),
					outMessage: toast(
						"success",
						isCancelledSilence(ended) ? "Silence cancelled" : "Silence ended",
					),
				}),
				onFailure: (failure): Return => ({
					model: settled,
					outMessage: errorToast("Couldn't end silence", failure),
				}),
			})
		},
		CompletedFetchWindows: ({ key, result }) => ({
			model: { ...model, windows: Keyed.accept(model.windows, key, result) },
			commands: [ReadHubClock()],
		}),
		ClickedRetryWindows: () => {
			const step = requestWindows(model, context, "Supersede")
			return { model: step.model, commands: step.commands }
		},
		ClickedNewWindow: () =>
			// Defaults are read off the clock: wait for it rather than open on 1970.
			model.nowMs === null
				? { model }
				: liftWindowDialog(
						model,
						context,
						WindowDialog.openNew(model.windowDialog, model.nowMs ?? 0, context.timeZone),
					),
		GotWindowDialogMessage: ({ message: child }) =>
			liftWindowDialog(model, context, WindowDialog.update(model.windowDialog, child)),
		ClickedToggleWindow: ({ windowId }) => toggleWindow(model, windowId),
		CompletedToggleWindow: ({ windowId, result }) => {
			const settled = { ...model, togglingWindowIds: withoutId(model.togglingWindowIds, windowId) }
			return Result.match(result, {
				onSuccess: (window): Return => ({
					...refreshWindows(settled, context),
					outMessage: toast(
						"success",
						window.enabled ? "Maintenance window enabled" : "Maintenance window disabled",
					),
				}),
				onFailure: (failure): Return => ({
					model: settled,
					outMessage: errorToast("Couldn't update the maintenance window", failure),
				}),
			})
		},
		ClickedConfirmDeleteWindow: () => confirmDeleteWindow(model),
		CompletedDeleteWindow: ({ result }) => deletedWindow(model, context, result),
		GotDeleteWindowDialogMessage: ({ message: child }) =>
			model.deletingWindowId !== null && Dialog.isDismissal(child)
				? { model }
				: updateDeleteWindowDialog(model, Dialog.update(model.deleteWindowDialog, child)),
		ClickedClearWindowFilter: () => ({
			model,
			outMessage: navigate({ ...model.search, window: undefined }, model.tab),
		}),
		ClickedConfirmDeleteMonitor: () => confirmDeleteMonitor(model),
		GotDeleteMonitorDialogMessage: ({ message: child }) =>
			model.deletingMonitorId !== null && Dialog.isDismissal(child)
				? { model }
				: updateDeleteMonitorDialog(model, Dialog.update(model.deleteMonitorDialog, child)),
		CompletedDeleteMonitor: ({ result }) => {
			const settled = { ...model, deletingMonitorId: null }
			return Result.match(result, {
				onSuccess: (): Return => {
					const closed = updateDeleteMonitorDialog(
						settled,
						Dialog.close(settled.deleteMonitorDialog),
					)
					const refreshed = refreshMonitors(closed.model, context)
					return {
						model: refreshed.model,
						commands: [...(closed.commands ?? []), ...(refreshed.commands ?? [])],
						outMessage: toast("success", "Monitor deleted"),
					}
				},
				onFailure: (failure): Return => ({
					model: settled,
					outMessage: errorToast("Couldn't delete the monitor", failure),
				}),
			})
		},
	})
