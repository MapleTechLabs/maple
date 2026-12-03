import { assert, describe, it } from "@effect/vitest"
import { BillingCustomerResolver } from "@maple/backend/services/billing/BillingCustomerResolver"
import { AutumnClient, type AutumnResult } from "@maple/backend/services/billing/autumn-http"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import { SECURITY_PRODUCT_FEATURE_ID } from "@maple/domain/billing"
import { OrgId } from "@maple/domain/http"
import { organizationFeatureFlagsFrom } from "@maple/domain/organization-feature-flags"
import { Effect, Layer, Schema } from "effect"
import { SecurityProductAccess } from "./SecurityProductAccess"

const ORG = Schema.decodeSync(OrgId)("org_security_product")

type Billing = "security_plan" | "other_plan" | "down"

const customer = (billing: Billing): AutumnResult =>
	billing === "down"
		? { statusCode: 503, response: { message: "autumn down" } }
		: {
				statusCode: 200,
				response: {
					id: ORG,
					flags:
						billing === "security_plan"
							? { [SECURITY_PRODUCT_FEATURE_ID]: { featureId: SECURITY_PRODUCT_FEATURE_ID } }
							: {},
				},
			}

const accessFor = (billing: Billing, metadata: unknown) => {
	const reads: Array<string> = []
	const autumn = Layer.mock(AutumnClient)({
		getOrCreateCustomer: () =>
			Effect.sync(() => {
				reads.push("customer")
				return customer(billing)
			}),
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
	it.effect("opens for an org outside the rollout that holds a security product plan", () =>
		Effect.gen(function* () {
			assert.isTrue(yield* accessFor("security_plan", {}).enabled)
		}),
	)

	it.effect("stays shut for a product's org with no plan and no flag", () =>
		Effect.gen(function* () {
			assert.isFalse(yield* accessFor("other_plan", { product: "acme" }).enabled)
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
