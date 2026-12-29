import { HttpApiBuilder } from "effect/http-api"
import type { AlertDeliveryEventDocument, AlertNotificationEventType } from "@maple/domain/http"
import { CurrentTenant, isAlertNotificationEventType } from "@maple/domain/http"
import type { V2AlertDelivery } from "@maple/domain/http/v2"
import { MapleApiV2, paginateOffsetQuery, timestamp, timestampOrNull } from "@maple/domain/http/v2"
import { Effect, Result, Array as Arr } from "effect"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { toCamelKeys, toSnakeKeys } from "./wire-keys"

const toV2Delivery = (
	doc: AlertDeliveryEventDocument & { readonly eventType: AlertNotificationEventType },
): V2AlertDelivery => ({
	...toSnakeKeys(doc),
	object: "alert_delivery",
	// Shipped iOS builds reject an unknown `status`; `delivery_status` carries the exact one.
	status: doc.status === "skipped" ? "success" : doc.status,
	delivery_status: doc.status,
	scheduled_at: timestamp(doc.scheduledAt),
	attempted_at: timestampOrNull(doc.attemptedAt),
})

export const HttpV2AlertDeliveriesLive = HttpApiBuilder.group(MapleApiV2, "alertDeliveries", (handlers) =>
	Effect.gen(function* () {
		const readModels = yield* AlertReadModelsService
		return handlers.handle("list", ({ query }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const { limit: _limit, cursor: _cursor, ...filters } = query
				const page = yield* paginateOffsetQuery(query, ({ limit, offset }) =>
					readModels
						.listDeliveryEvents(tenant.orgId, {
							...toCamelKeys(filters),
							notificationsOnly: true,
							limit,
							offset,
						})
						.pipe(
							Effect.map((response) =>
								Arr.filterMap(response.events, (doc) =>
									isAlertNotificationEventType(doc.eventType)
										? Result.succeed(toV2Delivery({ ...doc, eventType: doc.eventType }))
										: Result.failVoid,
								),
							),
						),
				)
				return { object: "list" as const, ...page }
			}),
		)
	}),
)
