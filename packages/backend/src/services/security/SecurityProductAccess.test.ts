import { assert, describe, it } from "@effect/vitest"
import { BillingCustomerResolver } from "@maple/backend/services/billing/BillingCustomerResolver"
import { AutumnClient, type AutumnResult } from "@maple/backend/services/billing/autumn-http"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import { OrgId } from "@maple/domain/http"
import { organizationFeatureFlagsFrom } from "@maple/domain/organization-feature-flags"
import { Effect, Layer, Schema } from "effect"
import { SecurityProductAccess } from "./SecurityProductAccess"

const ORG = Schema.decodeSync(OrgId)("org_security_product")

type Billing = "safesight_team" | "maple_plan" | "down"

const customer = (billing: Billing): AutumnResult =>
	billing === "down"
		? { statusCode: 503, response: { message: "autumn down" } }
		: {
				statusCode: 200,
				response: {
					id: ORG,
					flags:
						billing === "safesight_team"
							? { security_product: { featureId: "security_product" } }
							: {},
				},
			}

const die = () => Effect.die("not used by this test")

const accessFor = (billing: Billing, metadata: unknown) => {
	const reads: Array<string> = []
	const autumn = Layer.succeed(AutumnClient, {
		getOrCreateCustomer: () =>
			Effect.sync(() => {
				reads.push("customer")
				return customer(billing)
			}),
		aggregateEvents: die,
		attach: die,
		previewAttach: die,
		openCustomerPortal: die,
		listPlans: die,
		applyReward: die,
		cancelPlans: die,
		updateCustomerBillingControls: die,
		updateCustomerIdentity: die,
	})
	const layer = Layer.effect(SecurityProductAccess, SecurityProductAccess.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				autumn,
				BillingCustomerResolver.standalone,
				EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive)),
				OrganizationFeatureFlagsService.fixed(organizationFeatureFlagsFrom(metadata)),
			),
		),
	)
	const enabled = SecurityProductAccess.use((access) => access.enabled(ORG)).pipe(Effect.provide(layer))
	return { enabled, reads }
}

describe("SecurityProductAccess", () => {
	it.effect("opens for a Maple org that holds the Safesight Team plan", () =>
		Effect.gen(function* () {
			assert.isTrue(yield* accessFor("safesight_team", {}).enabled)
		}),
	)

	it.effect("stays shut for a Safesight-branded org with no plan and no flag", () =>
		Effect.gen(function* () {
			assert.isFalse(yield* accessFor("maple_plan", { brand: "safesight" }).enabled)
		}),
	)

	it.effect("opens on the rollout flag alone, without reading billing", () =>
		Effect.gen(function* () {
			const { enabled, reads } = accessFor("down", { securityposture: true })
			assert.isTrue(yield* enabled)
			assert.deepStrictEqual(reads, [])
		}),
	)

	it.effect("stays shut when billing cannot be read", () =>
		Effect.gen(function* () {
			assert.isFalse(yield* accessFor("down", {}).enabled)
		}),
	)
})
