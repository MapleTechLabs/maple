import { Array as Arr, Context, Effect } from "effect"
import { Env } from "@maple/backend-platform/Env"
import { ChatConnectorRegistry } from "@maple/backend-integrations/chat-outbound"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { MobilePushService } from "@maple/backend-notifications/push/MobilePushService"
import { makeAlertDeliveryWorker } from "./alert-delivery-worker"
import { makeAlertEscalationAdvancer } from "./alert-escalation-advancer"
import { AlertDestinationDelivery } from "@maple/backend-notifications/AlertDestinationDelivery"
import { AlertMemberNotifier } from "./AlertMemberNotifier"
import { AlertReadModelsService } from "./AlertReadModelsService"
import { ChatAlertPoster } from "@maple/backend-notifications/ChatAlertPoster"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { AlertRulePersistenceApi } from "./alert-incident-resolution"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"

const makePaging = Effect.gen(function* () {
	const memberNotifier = yield* AlertMemberNotifier
	const orgMembers = yield* OrgMembersService
	const chatConnectors = yield* ChatConnectorRegistry
	// Connectors a page can reach a person through; the rest are not paged at all.
	const directMessageConnectors = new Set(
		Arr.flatMap(chatConnectors, (connector) =>
			connector.outbound.directMessages === true ? [connector.id] : [],
		),
	)
	return (
		database: DatabaseApi,
		runtime: AlertRuntimeApi,
		rulePersistence: AlertRulePersistenceApi,
		notifications: AlertIncidentNotifications,
	) => {
		const escalationAdvancer = makeAlertEscalationAdvancer({
			database,
			runtime,
			orgMembers,
			directMessageConnectors,
			normalizeRuleRow: rulePersistence.normalizeRuleRow,
			notifications,
		})

		return {
			advanceEscalations: escalationAdvancer.advanceEscalations,
			drainMembers: memberNotifier.drain,
			drainMembersForOrg: memberNotifier.drainForOrg,
			listDueMemberOrgs: memberNotifier.listDueOrgs,
		}
	}
})

class AlertPaging extends Context.Service<AlertPaging>()("@maple/backend/services/AlertPaging", {
	make: makePaging,
}) {}

const make = Effect.gen(function* () {
	const env = yield* Env
	const readModels = yield* AlertReadModelsService
	const chatAlertPoster = yield* ChatAlertPoster
	const mobilePush = yield* MobilePushService
	const baseDestinationDelivery = yield* AlertDestinationDelivery
	const pagingFor = yield* AlertPaging.make

	// The queue and scheduler must share the same worker id and runtime.
	return (database: DatabaseApi, runtime: AlertRuntimeApi) => {
		const destinationDelivery = baseDestinationDelivery.withRuntime(runtime)
		const workerId = runtime.makeUuid()
		const makeWorkers = (
			rulePersistence: AlertRulePersistenceApi,
			notifications: AlertIncidentNotifications,
		) => {
			const deliveryWorker = makeAlertDeliveryWorker({
				database,
				runtime,
				workerId,
				destinationDelivery,
				chatAlertPoster,
				notifications,
			})
			return {
				processQueuedDeliveries: deliveryWorker.processQueuedDeliveries,
				processDestinationDeliveries: deliveryWorker.processDestinationDeliveries,
				listDueDestinations: deliveryWorker.listDueDestinations,
				...pagingFor(database, runtime, rulePersistence, notifications),
			}
		}
		return { env, readModels, mobilePush, destinationDelivery, workerId, makeWorkers }
	}
})

export class AlertDelivery extends Context.Service<AlertDelivery>()("@maple/backend/services/AlertDelivery", {
	make,
}) {}
