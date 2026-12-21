import { Array as Arr, Context, Effect } from "effect"
import { ChatConnectorRegistry } from "@maple/backend-integrations/chat-outbound"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { makeAlertEscalationAdvancer } from "./alert-escalation-advancer"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { AlertRulePersistenceApi } from "./alert-incident-resolution"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"

const make = Effect.gen(function* () {
	const orgMembers = yield* OrgMembersService
	const chatConnectors = yield* ChatConnectorRegistry
	// Connectors a page can reach a person through; the rest are not paged at all.
	const directMessageConnectors = new Set(
		Arr.flatMap(chatConnectors, (connector) =>
			connector.outbound.directMessages === true ? [connector.id] : [],
		),
	)
	return (options: {
		readonly database: DatabaseApi
		readonly runtime: AlertRuntimeApi
		readonly rulePersistence: AlertRulePersistenceApi
		readonly notifications: AlertIncidentNotifications
	}) =>
		makeAlertEscalationAdvancer({
			database: options.database,
			runtime: options.runtime,
			orgMembers,
			directMessageConnectors,
			normalizeRuleRow: options.rulePersistence.normalizeRuleRow,
			notifications: options.notifications,
		})
})

export class AlertEscalations extends Context.Service<AlertEscalations>()(
	"@maple/backend/services/AlertEscalations",
	{ make },
) {}
