import { AlertSignalType } from "@maple/domain/http"
import { Array as Arr, Option, Record as Rec, Schema } from "effect"
import { alertIncidentCauseLabel, type ServiceHealthCause } from "./service-health-rollup"

// Service health inputs the overview and the services list share: the synced alert incidents and the
// causes each service row reads from them.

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

/**
 * The causes of each service row: its open alert incidents, by `groupKey` (the service name). Indexed
 * once so each row is a lookup. The services list drops incidents with an empty `groupKey`
 * (`dropEmptyGroupKey`); the overview keeps them.
 */
export const serviceHealthCauses = (
	incidents: ReadonlyArray<HealthIncident>,
	options: { readonly dropEmptyGroupKey: boolean },
): ((serviceName: string) => ReadonlyArray<ServiceHealthCause>) => {
	const causes = Arr.groupBy(
		Arr.filter(
			incidents,
			(incident) =>
				incident.status === "open" &&
				incident.groupKey !== null &&
				!(options.dropEmptyGroupKey && incident.groupKey === ""),
		),
		(incident) => incident.groupKey ?? "",
	)
	return (serviceName) =>
		Option.match(Rec.get(causes, serviceName), {
			onNone: () => [],
			onSome: (found) =>
				Arr.map(found, (incident) => ({
					severity: incident.severity,
					label: alertIncidentCauseLabel(incident.signalType),
				})),
		})
}
