import { Array as Arr, Effect } from "effect"
import { HttpClient } from "effect/http"
import { EmailService } from "@maple/backend/platform/EmailService"
import { Env } from "@maple/backend/platform/Env"
import { ChatConnectorRegistry } from "@maple/backend/services/integrations/chat-outbound"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { MobilePushService } from "@maple/backend/services/push/MobilePushService"
import { makeAlertDeliveryWorker } from "./alert-delivery-worker"
import { makeAlertEscalationAdvancer } from "./alert-escalation-advancer"
import { makeAlertIncidentNotifications } from "./alert-incident-notifications"
import { alertDestinationKeyringFromEnv, makeAlertDestinationDelivery } from "./AlertDestinationDelivery"
import { AlertMemberNotifier } from "./AlertMemberNotifier"
import { AlertReadModelsService } from "./AlertReadModelsService"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { LinearIssueTracker } from "./LinearIssueTracker"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import type { AlertRuntimeApi } from "./AlertRuntime"
import type { AlertRulePersistenceApi } from "./alert-incident-resolution"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"

const makePaging = Effect.fnUntraced(function* (
	database: DatabaseApi,
	runtime: AlertRuntimeApi,
	rulePersistence: AlertRulePersistenceApi,
	notifications: AlertIncidentNotifications,
) {
	const memberNotifier = yield* AlertMemberNotifier
	const orgMembers = yield* OrgMembersService
	const chatConnectors = yield* ChatConnectorRegistry
	// Connectors a page can reach a person through; the rest are not paged at all.
	const directMessageConnectors = new Set(
		Arr.flatMap(chatConnectors, (connector) =>
			connector.outbound.directMessages === true ? [connector.id] : [],
		),
	)
	const escalationAdvancer = makeAlertEscalationAdvancer({
		database,
		runtime,
		orgMembers,
		directMessageConnectors,
		normalizeRuleRow: rulePersistence.normalizeRuleRow,
		notifications,
	})

	return { advanceEscalations: escalationAdvancer.advanceEscalations, drainMembers: memberNotifier.drain }
})

export const makeAlertDelivery = Effect.fnUntraced(function* (
	database: DatabaseApi,
	runtime: AlertRuntimeApi,
	warehouse: WarehouseQueryServiceApi,
	rulePersistence: AlertRulePersistenceApi,
) {
	const env = yield* Env
	const readModels = yield* AlertReadModelsService
	const httpClient = yield* HttpClient.HttpClient
	const email = yield* EmailService
	const chatAlertPoster = yield* ChatAlertPoster
	const mobilePush = yield* MobilePushService
	const keyring = yield* alertDestinationKeyringFromEnv(env)
	const destinationDelivery = makeAlertDestinationDelivery({
		keyring,
		appBaseUrl: env.MAPLE_APP_BASE_URL,
		runtime,
		httpClient,
		email,
		postChatAlert: chatAlertPoster.post,
		linear: yield* LinearIssueTracker,
		orgProduct: yield* OrgProductService,
	})
	const workerId = runtime.makeUuid()
	const notifications = makeAlertIncidentNotifications({
		database,
		env,
		runtime,
		warehouse,
		readModels,
		mobilePush,
		destinationDelivery,
	})
	const deliveryWorker = makeAlertDeliveryWorker({
		database,
		runtime,
		workerId,
		destinationDelivery,
		chatAlertPoster,
		notifications,
	})

	const paging = yield* makePaging(database, runtime, rulePersistence, notifications)
	return {
		destinationDelivery,
		notifications,
		mobilePush,
		workerId,
		processQueuedDeliveries: deliveryWorker.processQueuedDeliveries,
		...paging,
	}
})
