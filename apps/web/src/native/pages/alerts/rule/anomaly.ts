// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** An anomaly rule's sections: the anomalies in the window, and its routing configuration. */
import type { AlertDestinationDocument, AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { formatDateInTimezone, formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { ANOMALY_SIGNAL_LABELS } from "@maple/web-data/alerts/anomaly-rule"
import { formatAlertDuration } from "@maple/web-data/alerts/form-utils"
import { incidentTitle } from "@maple/web-data/alerts/overview-derive"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { RowLink } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Order } from "effect"
import { ALERT_SEVERITY_LABEL } from "../../../../page/alerts/shared/badges"
import { incidentHref } from "../../../../page/kit/alert-links"
import { AlertSeverityBadge, AlertStatusBadge } from "../../../kit/AlertMarks"

const INCIDENT_LIMIT = 20

/** The list shows when each anomaly opened, so the newest opening leads. */
const newestFirst = Order.flip(
	Order.mapInput(Order.Number, (incident: AlertIncidentDocument) => toEpochMs(incident.firstTriggeredAt)),
)

const overlaps = (incident: AlertIncidentDocument, range: Readonly<{ min: number; max: number }>): boolean =>
	toEpochMs(incident.firstTriggeredAt) <= range.max &&
	(incident.resolvedAt === null || toEpochMs(incident.resolvedAt) >= range.min)

/** The rule's anomaly incidents that were open at some point in the window, newest first. */
export const AnomalyIncidentsSection = <M>(
	h: Html.H<M>,
	options: Readonly<{
		incidents: ReadonlyArray<AlertIncidentDocument>
		range: Readonly<{ min: number; max: number }>
		rangeLabel: string
		now: number
		timeZone: string
	}>,
) => {
	const inWindow = Arr.take(
		Arr.sort(
			Arr.filter(options.incidents, (incident) => overlaps(incident, options.range)),
			newestFirst,
		),
		INCIDENT_LIMIT,
	)
	const at = (iso: string) =>
		`${formatDateInTimezone(iso, { timeZone: options.timeZone })} ${formatTimeInTimezone(iso, { timeZone: options.timeZone })}`
	return h.section.class("space-y-3").children(
		h.div
			.class("space-y-1")
			.children(
				Eyebrow(h, { as: "h2", className: "mb-0 block" }, [`Anomalies: ${options.rangeLabel}`]),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"What Maple's anomaly detector found in this rule's scope. The detector decides; this rule only routes.",
				),
			),
		inWindow.length === 0
			? Typography(h, { size: "sm", tone: "muted", as: "p" }).children("No anomalies in this window")
			: DividedList(h, { as: "ul" }).children(
					Arr.map(inWindow, (incident) =>
						HStack(h, {
							align: "center",
							wrap: true,
							as: "li",
							className: "relative gap-x-3 gap-y-1 px-4 py-3",
						})
							.key(incident.id)
							.children(
								AlertSeverityBadge(h, incident.peakSeverity ?? incident.severity),
								RowLink(h, {
									href: incidentHref(incident.id),
									className: "min-w-0 flex-1 truncate font-medium",
								}).children(incidentTitle(incident)),
								Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
									incident.status === "open"
										? `open since ${at(incident.firstTriggeredAt)}`
										: `${at(incident.firstTriggeredAt)} · lasted ${formatAlertDuration(incident.firstTriggeredAt, incident.resolvedAt)}`,
								),
							),
					),
				),
	)
}

const ValueList = <M>(h: Html.H<M>, values: ReadonlyArray<string>, all: string) =>
	values.length === 0
		? Typography(h, { weight: "medium", mono: true }).children(all)
		: HStack(h, { gap: "1", align: "stretch", justify: "end", wrap: true }).children(
				Arr.map(values, (value) => Badge(h, { variant: "outline" }).children(value)),
			)

const TierDestinations = <M>(
	h: Html.H<M>,
	ids: ReadonlyArray<string>,
	destinations: ReadonlyArray<AlertDestinationDocument>,
) => {
	const byId = new Map<string, string>(
		Arr.map(destinations, (destination) => [destination.id, destination.name]),
	)
	const names = Arr.flatMap(ids, (id): ReadonlyArray<string> => {
		const name = byId.get(id)
		return name === undefined ? [] : [name]
	})
	return names.length === 0 ? Typography(h, { tone: "muted" }).children("Nobody") : ValueList(h, names, "")
}

const Row = <M>(h: Html.H<M>, label: string, children: ReadonlyArray<View.Content<M> | string>) =>
	KeyValue(h, { label, wrap: true, className: "items-center" }, children)

/** An anomaly rule's configuration: its scope, each tier's destinations and its cadence. */
export const AnomalyConfiguration = <M>(
	h: Html.H<M>,
	rule: AlertRuleDocument,
	destinations: ReadonlyArray<AlertDestinationDocument>,
) => {
	const tier = (severity: "warning" | "critical"): ReadonlyArray<string> =>
		Arr.flatMap(rule.thresholds, (threshold): ReadonlyArray<string> =>
			threshold.severity === severity ? threshold.destinationIds : [],
		)
	return Panel(h, {}).children(
		PanelHeader(h, { title: "Configuration" }),
		PanelBody(h, "p-5").children(
			KeyValueList(h, {
				className: "grid grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2",
			}).children(
				rule.notes
					? Row(h, "Notes", [h.span.class("whitespace-pre-wrap").children(rule.notes)])
					: null,
				Row(h, "Signal", [Typography(h, { weight: "medium" }).children("Anomaly")]),
				Row(h, "Services", [ValueList(h, rule.serviceNames, "all")]),
				Row(h, "Environments", [ValueList(h, rule.environments, "all")]),
				Row(h, "Signals", [
					ValueList(
						h,
						Arr.map(rule.anomalySignals ?? [], (signal) => ANOMALY_SIGNAL_LABELS[signal]),
						"all",
					),
				]),
				Row(h, ALERT_SEVERITY_LABEL.warning, [TierDestinations(h, tier("warning"), destinations)]),
				Row(h, ALERT_SEVERITY_LABEL.critical, [TierDestinations(h, tier("critical"), destinations)]),
				Row(h, "Checked", [Typography(h, { weight: "medium" }).children("every 1m")]),
				Row(h, "Status", [
					HStack(h, { gap: "2", justify: "end" }).children(
						AlertStatusBadge(h, rule.enabled ? "ok" : "disabled", {
							label: rule.enabled ? "Enabled" : "Disabled",
						}),
					),
				]),
			),
		),
	)
}
