import { Context, Effect, Layer } from "effect"
import type { AlertDestinationId, AlertRuleId, OrgId } from "@maple/domain/http"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { AlertDestinationDelivery } from "@maple/backend-notifications/AlertDestinationDelivery"
import { AlertRuntime } from "@maple/backend-notifications/AlertRuntime"
import { ChatAlertPoster } from "@maple/backend-notifications/ChatAlertPoster"
import { makeAlertDeliveryWorker } from "./alert-delivery-worker"
import { AlertMemberNotifier } from "./AlertMemberNotifier"

/**
 * Sends what the alert queues hold: destination deliveries and the people an escalation paged.
 * Rows carry their payload and chart, so a drain needs neither rule evaluation nor the warehouse.
 */
export class AlertDeliveryService extends Context.Service<AlertDeliveryService>()(
	"@maple/backend/services/AlertDeliveryService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const runtime = yield* AlertRuntime
			const destinationDelivery = (yield* AlertDestinationDelivery).withRuntime(runtime)
			const chatAlertPoster = yield* ChatAlertPoster
			const members = yield* AlertMemberNotifier
			const workerId = runtime.makeUuid()
			const worker = makeAlertDeliveryWorker({
				database,
				runtime,
				workerId,
				destinationDelivery,
				chatAlertPoster,
			})

			/**
			 * Single-destination drain for the Effect Cluster `AlertDeliveryDestinationEntity`.
			 * Returns when the destination's earliest remaining row is due, or `null`.
			 */
			// The span keeps the name it had in `AlertsService`: saved queries read it.
			const drainDestination = Effect.fn("AlertsService.drainDestination")(function* (
				orgId: OrgId,
				destinationId: AlertDestinationId,
				ruleId?: AlertRuleId,
			) {
				if (ruleId !== undefined) {
					yield* Effect.annotateCurrentSpan("maple.alert.rule_id", ruleId)
				}
				return yield* worker.processDestinationDeliveries(orgId, destinationId, ruleId)
			})

			return {
				/** The scheduler claims rules and logs under the id its deliveries are leased with. */
				workerId,
				processQueuedDeliveries: worker.processQueuedDeliveries,
				listDueDestinations: worker.listDueDestinations,
				drainDestination,
				drainMembers: members.drain,
				listDueMemberOrgs: members.listDueOrgs,
			} as const
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(AlertDestinationDelivery.layer, ChatAlertPoster.layer, AlertMemberNotifier.layer),
		),
	)
}
