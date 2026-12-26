/** What the hub derives from its live rows and reads: the overview, the Inbox order, the silence suggestions. */
import {
	type AlertDeliveryEventDocument,
	type AlertDestinationDocument,
	type AlertIncidentDocument,
	isManagedSignalType,
} from "@maple/domain/http"
import { isDefaultAnomalyRule } from "@maple/web-data/alerts/anomaly-rule"
import { type AlertsOverviewReady, deriveOverview } from "@maple/web-data/alerts/overview"
import { visibleAlertTags } from "@maple/web-data/alerts/tag-grouping"
import {
	type AlertDestinationRow,
	type AlertIncidentRow,
	type AlertRuleRow,
	type AlertRuleStateRow,
	buildRuleStatesByRuleId,
	rowsToAlertDestinationDocuments,
	rowsToAlertIncidentDocuments,
	rowsToAlertRuleDocuments,
} from "@maple/web-data/collections/alerts"
import { Option, Order, Array as Arr, Record as Rec, String as Str } from "effect"
import { lastBy } from "../../../kit/last-by"
import { flowRoutedRuleIds, isRoutingUnknown, type RoutingFlows } from "../model/flows/routed-by"
import { sortIncidents } from "../model/shared/sort"
import type { AlertsTab } from "../../../route/search"
import type { ScopeSuggestions } from "../silence-dialog/form"
import type { InboxSignal, IncidentStatusFilter, RuleBucket } from "./messages"
import type { ServiceNamespaces } from "./uptime-groups"

/** The rows the overview reads; `null` rules or incidents (or clock) gate it. */
export type OverviewInputs = Readonly<{
	rules: ReadonlyArray<AlertRuleRow> | null
	states: ReadonlyArray<AlertRuleStateRow>
	incidents: ReadonlyArray<AlertIncidentRow> | null
	deliveries: ReadonlyArray<AlertDeliveryEventDocument>
	nowMs: number | null
	/** The org's alert flows; `null` until read. A rule a live flow routes notifies through it. */
	routingFlows: RoutingFlows | null
}>

const overviewFor = lastBy(
	([rules, states, incidents, deliveries, nowMs, routingFlows]: readonly [
		OverviewInputs["rules"],
		OverviewInputs["states"],
		OverviewInputs["incidents"],
		OverviewInputs["deliveries"],
		OverviewInputs["nowMs"],
		OverviewInputs["routingFlows"],
	]): Option.Option<AlertsOverviewReady> => {
		if (rules === null || incidents === null || nowMs === null) return Option.none()
		return Option.some(
			deriveOverview({
				rules: rowsToAlertRuleDocuments(rules, buildRuleStatesByRuleId(states)),
				incidents: rowsToAlertIncidentDocuments(incidents),
				states,
				deliveryEvents: deliveries,
				now: nowMs,
				flowRoutedRuleIds: flowRoutedRuleIds(routingFlows),
				// Not read yet, or failed: any rule may be routed, so none is flagged as notifying nobody.
				isFlowRoutingUnknown: routingFlows === null || isRoutingUnknown(routingFlows),
			}),
		)
	},
)

/** Rules and incidents gate the hub; states and deliveries degrade to empty while loading or failed. */
export const overviewOf = (inputs: OverviewInputs): Option.Option<AlertsOverviewReady> =>
	overviewFor([
		inputs.rules,
		inputs.states,
		inputs.incidents,
		inputs.deliveries,
		inputs.nowMs,
		inputs.routingFlows,
	])

/** An incident is about a service: its labels say so, else its stored "service (env)" label. */
export const isAboutService = (incident: AlertIncidentDocument, serviceName: string): boolean =>
	incident.labels?.service !== undefined
		? incident.labels.service === serviceName
		: incident.groupLabel === serviceName ||
			(incident.groupLabel != null && Str.startsWith(`${serviceName} (`)(incident.groupLabel))

/** The overview narrowed to one signal's rules and incidents (`smart_alert` or `anomaly`), and optionally one service. */
const signalOverviewFor = lastBy(
	([rules, states, incidents, deliveries, nowMs, signalType, serviceName]: readonly [
		OverviewInputs["rules"],
		OverviewInputs["states"],
		OverviewInputs["incidents"],
		OverviewInputs["deliveries"],
		OverviewInputs["nowMs"],
		"anomaly" | "smart_alert",
		string | undefined,
	]): Option.Option<AlertsOverviewReady> => {
		if (rules === null || incidents === null || nowMs === null) return Option.none()
		const matchingIncidents = Arr.filter(
			rowsToAlertIncidentDocuments(Arr.filter(incidents, (row) => row.signal_type === signalType)),
			(incident) => serviceName === undefined || isAboutService(incident, serviceName),
		)
		return Option.some(
			deriveOverview({
				rules: rowsToAlertRuleDocuments(
					Arr.filter(rules, (row) => row.signal_type === signalType),
					buildRuleStatesByRuleId(states),
				),
				incidents: matchingIncidents,
				states,
				deliveryEvents: deliveries,
				now: nowMs,
			}),
		)
	},
)

/** The overview narrowed to anomaly rules and incidents, and to one service when the view names one. */
export const anomalyOverviewOf = (
	inputs: Omit<OverviewInputs, "routingFlows">,
	serviceName: string | undefined,
): Option.Option<AlertsOverviewReady> =>
	signalOverviewFor([
		inputs.rules,
		inputs.states,
		inputs.incidents,
		inputs.deliveries,
		inputs.nowMs,
		"anomaly",
		serviceName,
	])

/** The overview narrowed to Maple AI Alerts incidents, and to one service when the view names one. */
export const smartAlertsOverviewOf = (
	inputs: Omit<OverviewInputs, "routingFlows">,
	serviceName: string | undefined,
): Option.Option<AlertsOverviewReady> =>
	signalOverviewFor([
		inputs.rules,
		inputs.states,
		inputs.incidents,
		inputs.deliveries,
		inputs.nowMs,
		"smart_alert",
		serviceName,
	])

/** The Inbox's signal view; old anomaly links say "anomalies". */
export const resolveSignal = (signal: string | undefined): InboxSignal =>
	signal === "smart_alert"
		? "smart_alert"
		: signal === "anomaly" || signal === "anomalies"
			? "anomaly"
			: null

/**
 * The first-run empty state fills the section: no rules yet, and on the Inbox nothing else to list
 * (an org with only monitors, SLOs, or Maple AI Alerts already has active alerting).
 */
export const isFirstRun = (
	signal: string | undefined,
	data: AlertsOverviewReady,
	tab: "inbox" | "rules",
	hasSmartAlerts = false,
): boolean => {
	const visibleRules = hasSmartAlerts
		? Arr.filter(data.rules, (rule) => !isDefaultAnomalyRule(rule))
		: data.rules
	if (visibleRules.length > 0) return false
	if (tab === "rules") return !hasSmartAlerts
	if (hasSmartAlerts) return false
	return (
		resolveSignal(signal) === null &&
		!Arr.some(data.openIncidents, (incident) => isManagedSignalType(incident.signalType)) &&
		!Arr.some(data.incidents, (incident) => incident.signalType === "anomaly")
	)
}

/** What still needs someone first, then what someone is on, then what waits on data. */
export const inboxOrder = (
	openIncidents: ReadonlyArray<AlertIncidentDocument>,
): ReadonlyArray<AlertIncidentDocument> => {
	const all = sortIncidents(openIncidents)
	return [
		...Arr.filter(all, (i) => i.holdReason === null && i.acknowledgedAt === null),
		...Arr.filter(all, (i) => i.holdReason === null && i.acknowledgedAt !== null),
		...Arr.filter(all, (i) => i.holdReason !== null),
	]
}

/** The open incidents the Inbox lists, in its order: what the list keys step over. */
export const inboxIncidentsOf = (
	tab: AlertsTab,
	signal: string | undefined,
	overview: Option.Option<AlertsOverviewReady>,
): ReadonlyArray<AlertIncidentDocument> =>
	tab !== "inbox" || resolveSignal(signal) !== null
		? []
		: Option.match(overview, {
				onNone: () => [],
				onSome: (data) => (isFirstRun(signal, data, "inbox") ? [] : inboxOrder(data.openIncidents)),
			})

/** A signal view lists open incidents unless the link asks for resolved or all of them. */
export const resolveIncidentStatus = (status: string | undefined): IncidentStatusFilter =>
	status === "resolved" || status === "all" ? status : "open"

const destinationsFor = lastBy(
	([rows]: readonly [ReadonlyArray<AlertDestinationRow>]): ReadonlyArray<AlertDestinationDocument> =>
		rowsToAlertDestinationDocuments(rows),
)

export const destinationsOf = (
	rows: ReadonlyArray<AlertDestinationRow>,
): ReadonlyArray<AlertDestinationDocument> => destinationsFor([rows])

const sortedNames = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
	Arr.sort(Arr.dedupe(Arr.filter(names, Str.isNonEmpty)), Order.String)

const silenceSuggestionsFor = lastBy(
	([rules, namespaces]: readonly [
		ReadonlyArray<AlertRuleRow> | null,
		ServiceNamespaces | null,
	]): ScopeSuggestions => {
		const documents = rowsToAlertRuleDocuments(rules ?? [], buildRuleStatesByRuleId([]))
		return {
			services: sortedNames([
				...Arr.flatMap(documents, (rule) => rule.serviceNames),
				...(namespaces === null ? [] : Rec.keys(namespaces)),
			]),
			environments: sortedNames(Arr.flatMap(documents, (rule) => rule.environments)),
			tags: sortedNames(Arr.flatMap(documents, (rule) => visibleAlertTags(rule.tags))),
		}
	},
)

/**
 * What the silence panel suggests, from what the hub already holds: the services, environments and
 * tags its rules name, and the services the Uptime section listed if it was opened.
 */
export const silenceSuggestionsOf = (
	rules: ReadonlyArray<AlertRuleRow> | null,
	namespaces: ServiceNamespaces | null,
): ScopeSuggestions => silenceSuggestionsFor([rules, namespaces])

/** `attention` is the legacy name of the blind bucket. */
export const resolveStatus = (status: string | undefined): RuleBucket | undefined => {
	switch (status) {
		case "firing":
		case "blind":
		case "healthy":
		case "disabled":
			return status
		case "attention":
			return "blind"
		default:
			return undefined
	}
}
