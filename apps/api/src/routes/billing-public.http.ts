import { HttpApiBuilder } from "effect/http-api"
import { HttpServerRequest } from "effect/http"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { CatalogPlan, CatalogPlansResponse, MapleApi } from "@maple/domain/http"
import { decodeUpstream, ensureOk } from "@maple/backend/services/billing/autumn-client"
import { AutumnClient } from "@maple/backend/services/billing/autumn-http"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { BillingCustomerResolver } from "@maple/backend/services/billing/BillingCustomerResolver"
import { TRIAL_PLAN_ID } from "@maple/domain/billing"
import { MAPLE_PRODUCT_ID, type Products, productOfPlan } from "@maple/domain/product"
import { Env } from "@maple/backend/platform/Env"

/** Tags each plan a configured product sells with that product, so a dashboard lists its own. */
export const withPlanProducts = (
	plans: ReadonlyArray<CatalogPlan>,
	products: Products,
): ReadonlyArray<CatalogPlan> =>
	Arr.map(plans, (plan) => {
		const product = productOfPlan(products, plan.id)
		return product === MAPLE_PRODUCT_ID ? plan : new CatalogPlan({ ...plan, product })
	})

// The plan catalog is the one billing operation that is NOT internal-only: it is
// served unauthenticated so a transient token-settle gap renders prices instead
// of a 401. Everything else moved to `/internal/billing` behind session auth.

export const HttpBillingPublicLive = HttpApiBuilder.group(MapleApi, "billingPublic", (handlers) =>
	Effect.gen(function* () {
		const auth = yield* AuthService
		const autumn = yield* AutumnClient
		const billingCustomers = yield* BillingCustomerResolver
		const env = yield* Env

		return handlers.handle("listPlans", () =>
			Effect.gen(function* () {
				// Public route: resolve the tenant optionally so an onboarding token gap
				// still serves the catalog, while authed callers get per-customer
				// `customerEligibility` (autumn marks listPlans' customerId optional).
				const req = yield* HttpServerRequest.HttpServerRequest
				const tenant = yield* Effect.option(auth.resolveTenant(req.headers as Record<string, string>))
				// A member org's eligibility is its billing org's. Without it, the plain catalog.
				const customerId = Option.isNone(tenant)
					? undefined
					: yield* billingCustomers
							.customerFor(tenant.value.orgId)
							.pipe(Effect.orElseSucceed(() => undefined))
				const result = yield* autumn.listPlans(customerId)
				const response = yield* ensureOk(result)
				// Autumn wraps the catalog as `{ list: [...] }`.
				const list = (response as { list?: unknown })?.list ?? response
				const plans = yield* decodeUpstream(Schema.Array(CatalogPlan), list)
				// The no-card trial is started by onboarding, never picked from the catalog.
				return new CatalogPlansResponse({
					plans: withPlanProducts(
						Arr.filter(plans, (plan) => plan.id !== TRIAL_PLAN_ID),
						env.products,
					),
				})
			}),
		)
	}),
)
