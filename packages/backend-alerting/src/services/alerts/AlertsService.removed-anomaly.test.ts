import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import type { IncidentPushEvent } from "@maple/backend-notifications/push/MobilePushService"
import { executeSql, useFreshTestDb } from "@maple/backend-testing/test-pglite"
import {
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	makeLayer,
	makeWarehouseStub,
	tracesRow,
} from "./alerts-service-test-support"

const freshDb = useFreshTestDb()

const orgId = asOrgId("org_removed_anomaly")
const userId = asUserId("user_removed_anomaly")

describe("anomaly rules left over from the removed detector", () => {
	it.effect(
		"closes what a leftover rule has open, tells its destination, then lets the destination go",
		() => {
			const testDb = freshDb()
			const events: Array<string> = []
			const pushes: Array<IncidentPushEvent> = []
			const fetchImpl: typeof fetch = async (_input, init) => {
				const text = await new Response(init?.body).text()
				events.push(/"eventType":"(\w+)"/.exec(text)?.[1] ?? text)
				return new Response("ok", { status: 200 })
			}
			const breaching = tracesRow({ errorRate: 20, count: 100 })
			const layer = Layer.mergeAll(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [breaching] }), {
					fetch: fetchImpl,
					pushes,
				}),
				testDb.layer,
			)
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				const tick = Effect.gen(function* () {
					yield* TestClock.adjust(Duration.minutes(1))
					yield* alerts.runSchedulerTick()
				})
				const statuses = Effect.map(alerts.listIncidents(orgId), ({ incidents }) =>
					Arr.map(incidents, (incident) => incident.status),
				)
				yield* tick
				yield* tick
				assert.deepStrictEqual(yield* statuses, ["open"])

				// No API writes an anomaly rule any more, so the stored row becomes one directly.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"update alert_rules set signal_type = 'anomaly', minimum_sample_count = 0, consecutive_healthy_required = 1 where id = $1",
						[rule.id],
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"update alert_incidents set signal_type = 'anomaly' where rule_id = $1",
						[rule.id],
					),
				)
				yield* tick
				yield* tick
				yield* tick

				assert.deepStrictEqual(yield* statuses, ["resolved"])
				assert.deepStrictEqual(events, ["trigger", "resolve"])
				// A push for an ended anomaly says "The anomaly ended" unless it carries this note.
				assert.deepStrictEqual(
					Arr.map(pushes, (push) => push.resolutionNote),
					[null, "Anomaly detection was removed"],
				)

				// The rule cannot be edited any more, so it must not keep its destination from being deleted.
				yield* alerts.deleteDestination(orgId, adminGrants, destination.id)
			}).pipe(Effect.provide(layer))
		},
	)
})
