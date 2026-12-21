/** What the hub's views and update read: the reads settled into plain values, and the derived overview. */
import type { AlertDeliveryEventDocument, AlertDestinationDocument } from "@maple/domain/http"
import type {
	V2AlertMaintenanceWindow,
	V2AlertSilence,
	V2EscalationChain,
	V2OnCallSchedule,
	V2SmartAlertsSettings,
	V2SmartAlertsShadow,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { AlertsOverviewReady } from "@maple/web-data/alerts/overview"
import type {
	AlertDestinationRow,
	AlertIncidentRow,
	AlertRuleRow,
	AlertRuleStateRow,
} from "@maple/web-data/collections/alerts"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { withAcknowledgement } from "../model/shared/commands"
import type { OrgMember } from "../model/shared/org-members"
import type { Grants } from "../../../kit/session-grants"
import type { SloListRow } from "../../../queries/alerts-hub"
import { type RoutingFlows, routingFlowsOfRead } from "../model/flows/routed-by"
import type { HubModel, HubProps, HubQueries } from "./def"
import { destinationsOf, inboxIncidentsOf, overviewOf } from "./derive"
import type { ServiceNamespaces } from "./uptime-groups"
import { latestValueOf as valueOf } from "../../../queries/result"

/** A section's list read: not asked yet or loading, answered, or failed with its words. */
export type Read<A> =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Loaded"; value: A }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>

/**
 * A read as `Read`; a refresh keeps the last answer on screen, a failed refresh too, and a failure
 * being read again is loading.
 */
export const readOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Read<A> =>
	Option.match(AsyncResult.value(result), {
		onSome: (value): Read<A> => ({ _tag: "Loaded", value }),
		onNone: () => freshReadOf(result),
	})

const freshReadOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Read<A> =>
	AsyncResult.matchWithError(result, {
		onInitial: (): Read<A> => ({ _tag: "Loading" }),
		onError: (failure): Read<A> => (result.waiting ? { _tag: "Loading" } : { _tag: "Failed", failure }),
		onDefect: (defect): Read<A> =>
			result.waiting ? { _tag: "Loading" } : { _tag: "Failed", failure: toLoadFailure(defect) },
		onSuccess: (value): Read<A> => ({ _tag: "Loaded", value: value.value }),
	})

/** The read's latest answer, a failed refresh's previous one included; `null` before any. */
export { valueOf }

/** The loaded list, or none while loading or failed. */
export const listOf = <A>(read: Read<ReadonlyArray<A>>): ReadonlyArray<A> =>
	read._tag === "Loaded" ? read.value : []

type LiveRead<A> = AsyncResult.AsyncResult<
	Readonly<{ _tag: "Rows"; rows: ReadonlyArray<A> }> | Readonly<{ _tag: "Unavailable" }>,
	unknown
>

const liveRowsOf = <A>(result: LiveRead<A>): ReadonlyArray<A> | null => {
	const value = valueOf(result)
	return value !== null && value._tag === "Rows" ? value.rows : null
}

/** Both live rules and live incidents have delivered rows (safe to retire overview fallback snapshots). */
export const isOverviewLive = (queries: Pick<HubQueries, "rules" | "incidents">): boolean =>
	liveRowsOf(queries.rules) !== null && liveRowsOf(queries.incidents) !== null

const isUnavailable = <A>(result: LiveRead<A>): boolean => valueOf(result)?._tag === "Unavailable"

export type HubState = Readonly<
	Grants & {
		props: HubProps
		model: HubModel
		/** The session answered (or there is none to ask). */
		isSessionLoaded: boolean
		rules: ReadonlyArray<AlertRuleRow> | null
		states: ReadonlyArray<AlertRuleStateRow>
		incidents: ReadonlyArray<AlertIncidentRow> | null
		destinationRows: ReadonlyArray<AlertDestinationRow>
		/** The destinations have synced or loaded from the HTTP snapshot. */
		isDestinationsLoaded: boolean
		/** Live sync and the HTTP fallback both failed to load destinations. */
		isDestinationsFailed: boolean
		destinations: ReadonlyArray<AlertDestinationDocument>
		/** The active tab is rendering a plain-HTTP `/v2` snapshot because live sync is unavailable. */
		isDegraded: boolean
		/** Live sync and the HTTP fallback both failed before delivering rules and incidents. */
		isLoadFailed: boolean
		deliveries: ReadonlyArray<AlertDeliveryEventDocument>
		routingDeliveries: Read<ReadonlyArray<AlertDeliveryEventDocument>>
		overview: Option.Option<AlertsOverviewReady>
		monitors: Read<ReadonlyArray<V2UptimeMonitor>>
		namespaces: Read<ServiceNamespaces>
		slos: Read<ReadonlyArray<SloListRow>>
		chains: Read<ReadonlyArray<V2EscalationChain>>
		schedules: Read<ReadonlyArray<V2OnCallSchedule>>
		schedulesReadAtMs: number | null
		/** `null` until the directory answers (or when it failed): names read "Member". */
		members: ReadonlyArray<OrgMember> | null
		silences: Read<ReadonlyArray<V2AlertSilence>>
		windows: Read<ReadonlyArray<V2AlertMaintenanceWindow>>
		/** The org's alert flows (`alertFlows` rollout); `null` until read, none route outside it. */
		routingFlows: RoutingFlows | null
		/** The org has Maple AI Alerts enabled (`smartAlertsShadow` rollout and `telemetry:read`). */
		hasSmartAlerts: boolean
		smartAlertsStatus: Read<V2SmartAlertsShadow>
		smartAlertsSettings: Read<V2SmartAlertsSettings>
		nowMs: number
	}
>

const scheduleRead = (result: HubQueries["schedules"]): Read<ReadonlyArray<V2OnCallSchedule>> => {
	const read = readOf(result)
	return read._tag === "Loaded" ? { _tag: "Loaded", value: read.value.schedules } : read
}

export const stateOf = (props: HubProps, model: HubModel, queries: HubQueries): HubState => {
	const liveIncidents = liveRowsOf(queries.incidents)
	const liveRules = liveRowsOf(queries.rules)
	const liveStates = valueOf(queries.states)
	const liveDestinations = liveRowsOf(queries.destinations)
	const isDestinationsFallbackRequested = model.isDestinationsSnapshotRequested || model.isSnapshotRequested
	const snapshotRules = model.isSnapshotRequested ? valueOf(queries.rulesSnapshot) : null
	const snapshotIncidents = model.isSnapshotRequested ? valueOf(queries.incidentsSnapshot) : null
	const snapshotDestinations = isDestinationsFallbackRequested
		? valueOf(queries.destinationsSnapshot)
		: null

	const rawIncidents = liveIncidents ?? snapshotIncidents
	const incidents =
		rawIncidents === null ? null : Arr.reduce(model.acknowledged, rawIncidents, withAcknowledgement)
	const rules = liveRules ?? snapshotRules?.rules ?? null
	const states = liveStates ?? snapshotRules?.states ?? []
	const destinationRows = liveDestinations ?? snapshotDestinations ?? []
	const deliveries = valueOf(queries.deliveries) ?? []
	const routingFlows = routingFlowsOfRead(props.context.hasAlertFlows, queries.flows)

	const isOverviewDegraded =
		(liveRules === null && snapshotRules !== null) ||
		(liveIncidents === null && snapshotIncidents !== null)
	const isDestinationsDegraded = liveDestinations === null && snapshotDestinations !== null
	const isDegraded =
		props.tab === "routing"
			? isDestinationsDegraded
			: props.tab === "inbox" || props.tab === "rules"
				? isOverviewDegraded
				: false

	const rulesFailed =
		liveRules === null &&
		isUnavailable(queries.rules) &&
		model.isSnapshotRequested &&
		AsyncResult.isFailure(queries.rulesSnapshot)
	const incidentsFailed =
		liveIncidents === null &&
		isUnavailable(queries.incidents) &&
		model.isSnapshotRequested &&
		AsyncResult.isFailure(queries.incidentsSnapshot)

	return {
		props,
		model,
		grants: props.context.requiresSession ? (valueOf(queries.grants) ?? []) : Policy.allPermissions,
		isSessionLoaded: !props.context.requiresSession || AsyncResult.isSuccess(queries.grants),
		rules,
		states,
		incidents,
		destinationRows,
		isDestinationsLoaded: liveDestinations !== null || snapshotDestinations !== null,
		isDestinationsFailed:
			liveDestinations === null &&
			isUnavailable(queries.destinations) &&
			isDestinationsFallbackRequested &&
			AsyncResult.isFailure(queries.destinationsSnapshot),
		destinations: destinationsOf(destinationRows),
		isDegraded,
		isLoadFailed: (rules === null || incidents === null) && (rulesFailed || incidentsFailed),
		deliveries,
		routingDeliveries: readOf(queries.routingDeliveries),
		overview: overviewOf({ rules, states, incidents, deliveries, nowMs: model.nowMs, routingFlows }),
		monitors: readOf(queries.monitors),
		namespaces: readOf(queries.namespaces),
		slos: readOf(queries.slos),
		chains: readOf(queries.chains),
		schedules: scheduleRead(queries.schedules),
		schedulesReadAtMs: valueOf(queries.schedules)?.readAtMs ?? null,
		members: valueOf(queries.members),
		silences: readOf(queries.silences),
		windows: readOf(queries.windows),
		routingFlows,
		hasSmartAlerts: props.context.hasSmartAlerts === true,
		smartAlertsStatus: readOf(queries.smartAlertsStatus),
		smartAlertsSettings: readOf(queries.smartAlertsSettings),
		nowMs: model.nowMs ?? 0,
	}
}

/** The open incidents the Inbox lists, in its order. */
export const inboxIncidents = (state: HubState) =>
	inboxIncidentsOf(state.props.tab, state.props.search.signal, state.overview)

export const canManageAlerts = (state: Grants): boolean => Policy.can(state.grants, "alerts:manage")
export const canRespondToIncidents = (state: Grants): boolean => Policy.can(state.grants, "incidents:respond")
