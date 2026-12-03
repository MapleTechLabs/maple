import type { AnomalyIncidentId } from "@maple/domain/http"
import { AppRoute, hrefOf } from "../../../route/index"

// One anomaly as a list row.

export const anomalyHref = (incidentId: AnomalyIncidentId) => hrefOf(AppRoute.Anomaly({ incidentId }))
