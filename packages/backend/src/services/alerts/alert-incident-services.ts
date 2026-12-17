import { makeAlertIncidentNotifications } from "./alert-incident-notifications"
import { makeAlertIncidentResolution } from "./alert-incident-resolution"
import { makeAlertRuleClaims } from "./alert-rule-claims"
import { makeAlertRulePersistence } from "./AlertRulesService"

/** The scheduler and the standalone lifecycle share the same incident rules and queue.
 * Only payload construction is needed from the delivery implementation. */
export function makeAlertIncidentServices(options: Parameters<typeof makeAlertIncidentNotifications>[0]) {
	const { database, runtime, warehouse } = options
	const rulePersistence = makeAlertRulePersistence({ database, runtime })
	const ruleClaims = makeAlertRuleClaims({ database, warehouse })
	const notifications = makeAlertIncidentNotifications(options)
	const incidentResolution = makeAlertIncidentResolution({
		database,
		runtime,
		rulePersistence,
		ruleClaims,
		notifications,
	})
	return { rulePersistence, ruleClaims, notifications, incidentResolution }
}
