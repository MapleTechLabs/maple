import { Context, Effect } from "effect"
import { Env } from "@maple/backend-platform/Env"
import { AlertDestinationDelivery } from "@maple/backend-notifications/AlertDestinationDelivery"
import { MobilePushService } from "@maple/backend-notifications/push/MobilePushService"
import { AlertEscalations } from "./alert-escalations"
import { makeAlertIncidentServices } from "./alert-incident-services"
import { AlertReadModelsService } from "./AlertReadModelsService"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"

const make = Effect.gen(function* () {
	const env = yield* Env
	const readModels = yield* AlertReadModelsService
	const mobilePush = yield* MobilePushService
	const baseDestinationDelivery = yield* AlertDestinationDelivery
	const escalationsFor = yield* AlertEscalations.make

	/** What evaluation opens, resolves and escalates incidents with, on the scheduler's runtime. */
	return (options: {
		readonly database: DatabaseApi
		readonly runtime: AlertRuntimeApi
		readonly warehouse: WarehouseQueryServiceApi
	}) => {
		const { database, runtime } = options
		const destinationDelivery = baseDestinationDelivery.withRuntime(runtime)
		const shared = { ...options, mobilePush, destinationDelivery }
		const incidents = makeAlertIncidentServices({ ...shared, env, readModels })
		const { advanceEscalations } = escalationsFor({
			database,
			runtime,
			rulePersistence: incidents.rulePersistence,
			notifications: incidents.notifications,
		})
		return { services: { ...shared, ...incidents }, advanceEscalations }
	}
})

export class AlertIncidents extends Context.Service<AlertIncidents>()(
	"@maple/backend/services/AlertIncidents",
	{ make },
) {}
