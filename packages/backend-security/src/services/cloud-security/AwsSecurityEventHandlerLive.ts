import {
	AWS_EVENT_STORED,
	AwsSecurityEventHandler,
	ignoredAwsEvent,
} from "@maple/backend-integrations/aws/event-handlers"
import { Array as Arr, Effect, Layer, Option } from "effect"
import { CloudSecurityStore } from "./CloudSecurityStore"
import { findingEvent } from "./eventbridge-findings"

/**
 * Stores the findings an event carries as the poller stores them; the poller still reconciles
 * anything an event missed.
 */
export const AwsSecurityEventHandlerLive = Layer.effect(
	AwsSecurityEventHandler,
	Effect.gen(function* () {
		const store = yield* CloudSecurityStore
		return {
			handle: Effect.fn("AwsSecurityEventHandler.handle")(function* (connection, body, receivedAt) {
				const { connectionId, orgId, accountId } = connection
				const event = findingEvent(accountId, body, receivedAt)
				if (Option.isNone(event)) return ignoredAwsEvent("not_a_finding_event")
				const { source, region, findings, skipped, overCap } = event.value
				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.aws.connection_id": connectionId,
					"maple.cloud_security.source": source,
					"maple.aws.region": region,
					"maple.cloud_security.findings": findings.length,
					"maple.cloud_security.skipped": skipped,
					"maple.cloud_security.over_cap": overCap,
				})
				// Only the poller closes what a region no longer reports: a region it does not read
				// would keep its findings open for good.
				if (!(yield* store.knowsRegion(orgId, connectionId, region))) {
					return ignoredAwsEvent("unknown_region")
				}
				const stored = yield* store.upsertFindings(
					Arr.map(findings, (finding) => ({
						...finding,
						orgId,
						provider: "aws" as const,
						connectionId,
						accountId,
						region,
						source,
					})),
					receivedAt,
				)
				if (!stored) return ignoredAwsEvent("security_disabled")
				yield* store.recordPush({ orgId, provider: "aws", connectionId, region, source }, receivedAt)
				return AWS_EVENT_STORED
			}),
		}
	}),
).pipe(Layer.provide(CloudSecurityStore.layer))
