import { makeAlertIncidentNotifications } from "./alert-incident-notifications"
import { makeAlertIncidentResolution } from "./alert-incident-resolution"
import { makeAlertRuleClaims } from "./alert-rule-claims"
import { makeAlertRulePersistence } from "./AlertRulesService"

/** The scheduler and the standalone lifecycle share the same incident rules and queue.
 * Only payload construction is needed from the delivery implementation. */
export function makeAlertIncidentServices(options: Parameters<typeof makeAlertIncidentNotifications>[0]) {
	const { database, runtime, warehouse } = options
	const notifications = makeAlertIncidentNotifications(options)
	const rulePersistence = makeAlertRulePersistence({ database, runtime, notifications })
	const ruleClaims = makeAlertRuleClaims({ database, warehouse })
	const incidentResolution = makeAlertIncidentResolution({
		database,
		runtime,
		rulePersistence,
		ruleClaims,
		notifications,
	})
	return { rulePersistence, ruleClaims, notifications, incidentResolution }
}
