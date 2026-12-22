import { anomalyAffectsServiceHealth } from "@maple/web-data/anomalies/format"
import { AlertSignalType, type AnomalySignalType } from "@maple/domain/http"
import { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { Schema, Array as Arr, Option } from "effect"
import { alertIncidentCauseLabel, anomalyDirection, type ServiceHealthCause } from "./service-health-rollup"

// Service health inputs the overview and the services list share: the synced alert incidents, the
// open anomaly counts, and the causes each service row reads from them.

/** The alert-incident fields service health reads (`rowToAlertIncidentDocument`). */
export const HealthIncident = Schema.Struct({
	/** The incident's own id, for a link to it. */
	id: Schema.optionalKey(Schema.String),
	ruleId: Schema.String,
	/** The rule's name when the incident opened, so the overview strip can say what fires. */
	ruleName: Schema.String,
	status: Schema.String,
	groupKey: Schema.NullOr(Schema.String),
	severity: Schema.Literals(["warning", "critical"]),
	/** `uptime` incidents read as a failing check rather than a generic alert. */
	signalType: AlertSignalType,
})

export type HealthIncident = typeof HealthIncident.Type

const ANOMALY_LABEL = new Map<AnomalySignalType, string>([
	["error_rate", "Error rate anomaly"],
	["latency_p95", "Latency anomaly"],
	["throughput", "Traffic outage"],
	["error_spike", "Error frequency increase"],
	["log_volume", "Log volume anomaly"],
])

const ANOMALY_METRIC = new Map<AnomalySignalType, ServiceHealthCause["metric"]>([
	["error_rate", "error"],
	["latency_p95", "latency"],
	["throughput", "traffic"],
	["log_volume", "error"],
])

/** Every count row is an open incident; a stale or `error_spike` one leaves health alone. */
const affectsHealth = (row: V2AnomalyServiceCount, nowMs: number): boolean =>
	anomalyAffectsServiceHealth(
		{ status: "open", signalType: row.signal_type, lastTriggeredAt: row.last_triggered_at },
		nowMs,
	)

const serviceKey = (name: string, environment: string): string => `${name}\u0000${environment}`

const groupCauses = <A>(
	rows: ReadonlyArray<A>,
	keyOf: (row: A) => string,
	causeOf: (row: A) => ServiceHealthCause,
): Map<string, Array<ServiceHealthCause>> => {
	const byKey = new Map<string, Array<ServiceHealthCause>>()
	Arr.forEach(rows, (row) => {
		const key = keyOf(row)
		const list = byKey.get(key)
		if (list) list.push(causeOf(row))
		else byKey.set(key, [causeOf(row)])
	})
	return byKey
}

/**
 * The causes of each service row: open alert incidents by `groupKey` (the service name), then
 * affecting anomalies by service and environment. Indexed once so each row is a lookup. The services
 * list drops incidents with an empty `groupKey` (`dropEmptyGroupKey`); the overview keeps them.
 */
export const serviceHealthCauses = (
	incidents: ReadonlyArray<HealthIncident>,
	anomalies: ReadonlyArray<V2AnomalyServiceCount>,
	nowMs: number,
	options: { readonly dropEmptyGroupKey: boolean },
): ((serviceName: string, environment: string) => ReadonlyArray<ServiceHealthCause>) => {
	const alertCauses = groupCauses(
		Arr.filter(
			incidents,
			(incident) =>
				incident.status === "open" &&
				incident.groupKey !== null &&
				!(options.dropEmptyGroupKey && incident.groupKey === ""),
		),
		(incident) => incident.groupKey ?? "",
		(incident) => ({ severity: incident.severity, label: alertIncidentCauseLabel(incident.signalType) }),
	)
	const anomalyCauses = groupCauses(
		Arr.filter(anomalies, (row) => affectsHealth(row, nowMs)),
		(row) => serviceKey(row.service_name, row.deployment_env || "unknown"),
		(row) => {
			const metric = ANOMALY_METRIC.get(row.signal_type)
			return {
				severity: row.severity,
				label: ANOMALY_LABEL.get(row.signal_type) ?? "",
				...Option.match(Option.fromUndefinedOr(metric), {
					onNone: () => undefined,
					onSome: (metric) => ({ metric }),
				}),
				direction: anomalyDirection(row.signal_type),
			}
		},
	)
	return (serviceName, environment) => [
		...(alertCauses.get(serviceName) ?? []),
		...(anomalyCauses.get(serviceKey(serviceName, environment)) ?? []),
	]
}
