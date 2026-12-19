import { assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Layer, Number as Num } from "effect"
import { TestRunner } from "effect/cluster"
import { TestClock } from "effect/testing"
import { dispatchAlertingClusterTrigger, makeAlertingClusterLayers } from "./alerting-cluster"

describe("alerting-cluster entities", () => {
	it.effect(
		"sleeps FixVerificationEntity until verifyAfter, loops past 48 steps, and stops on null",
		() => {
			const calls: Array<string> = []
			const targetSteps = 55
			const layer = makeAlertingClusterLayers({
				fixVerification: (orgId, verificationId) =>
					Clock.currentTimeMillis.pipe(
						Effect.map((now) => {
							calls.push(`${orgId}:${verificationId}`)
							return { nextAtMs: calls.length < targetSteps ? Num.sum(now, 60_000) : null }
						}),
					),
				customDomain: () => Effect.succeed({ nextAtMs: null }),
				alertFlowRun: () => Effect.succeed({ nextWakeAt: null }),
				alertDelivery: () => Effect.succeed({ nextAtMs: null }),
				alertMemberDelivery: () => Effect.succeed({ nextAtMs: null }),
				issueEscalation: () => Effect.succeed({ nextAtMs: null }),
				smartAlerts: () => Effect.succeed({ nextAtMs: null }),
			}).pipe(Layer.provideMerge(TestRunner.layer))

			return Effect.gen(function* () {
				yield* dispatchAlertingClusterTrigger({
					_tag: "FixVerification",
					orgId: "org_1",
					verificationId: "ver_1",
					attempt: 0,
					verifyAfter: 60_000,
				})
				yield* TestClock.adjust("59 seconds")
				assert.deepStrictEqual(calls, [])

				yield* TestClock.adjust("2 seconds")
				assert.deepStrictEqual(calls, ["org_1:ver_1"])

				for (let i = 1; i < targetSteps; i = Num.increment(i)) {
					yield* TestClock.adjust("65 seconds")
				}
				assert.lengthOf(calls, targetSteps)

				// Terminal once null returned.
				yield* TestClock.adjust("5 minutes")
				assert.lengthOf(calls, targetSteps)
			}).pipe(Effect.provide(layer))
		},
	)

	it.effect(
		"dispatches CustomDomain, AlertFlowRun, AlertDelivery, MemberDelivery, Escalation, and SmartAlerts",
		() => {
			const seen: Array<string> = []
			const layer = makeAlertingClusterLayers({
				fixVerification: () => Effect.succeed({ nextAtMs: null }),
				customDomain: ({ orgId, pageId, hostname, revalidate }) =>
					Effect.sync(() => {
						seen.push(`domain:${orgId}:${pageId}:${hostname}:${revalidate}`)
						return { nextAtMs: null }
					}),
				alertFlowRun: (orgId, runId, options) =>
					Effect.sync(() => {
						seen.push(`flow:${orgId}:${runId}:force=${String(options?.force === true)}`)
						return { nextWakeAt: null }
					}),
				alertDelivery: (orgId, destinationId) =>
					Effect.sync(() => {
						seen.push(`delivery:${orgId}:${destinationId}`)
						return { nextAtMs: null }
					}),
				alertMemberDelivery: (orgId) =>
					Effect.sync(() => {
						seen.push(`member:${orgId}`)
						return { nextAtMs: null }
					}),
				issueEscalation: (orgId, escalationId) =>
					Effect.sync(() => {
						seen.push(`escalation:${orgId}:${escalationId}`)
						return { nextAtMs: null }
					}),
				smartAlerts: (orgId) =>
					Effect.sync(() => {
						seen.push(`smart:${orgId}`)
						return { nextAtMs: null }
					}),
			}).pipe(Layer.provideMerge(TestRunner.layer))

			return Effect.gen(function* () {
				yield* dispatchAlertingClusterTrigger({
					_tag: "CustomDomain",
					orgId: "org_1",
					pageId: "page_1",
					hostname: "status.example.com",
					immediate: true,
					revalidate: true,
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "AlertFlowRun",
					orgId: "org_1",
					runId: "run_1",
					immediate: true,
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "AlertDeliveryDestination",
					orgId: "org_1",
					destinationId: "dest_1",
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "AlertMemberNotifications",
					orgId: "org_1",
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "IssueEscalation",
					orgId: "org_1",
					escalationId: "esc_1",
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "SmartAlertsNotify",
					orgId: "org_1",
				})

				yield* TestClock.adjust("1 second")
				assert.sameMembers(seen, [
					"domain:org_1:page_1:status.example.com:true",
					"flow:org_1:run_1:force=true",
					"delivery:org_1:dest_1",
					"member:org_1",
					"escalation:org_1:esc_1",
					"smart:org_1",
				])
			}).pipe(Effect.provide(layer))
		},
	)
})
