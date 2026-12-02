/**
 * Whether an organization may use the security product: All findings, owners and due dates,
 * finding tickets, repository scans and Compliance. Either the `securityPosture` rollout flag is
 * on, or the org holds a plan carrying the `security_product` feature (Safesight Team). The org's
 * brand never decides it: anyone can create a Safesight org, only a plan pays for one.
 */
import { customerHasFlag, SECURITY_PRODUCT_FEATURE_ID } from "@maple/domain/billing"
import type { OrgId } from "@maple/domain/http"
import { EdgeCacheService } from "@maple/cache"
import { Context, Effect, Layer } from "effect"
import { BillingCustomerResolver } from "@maple/backend/services/billing/BillingCustomerResolver"
import { ensureOk, readCustomerCached } from "@maple/backend/services/billing/autumn-client"
import { AutumnClient } from "@maple/backend/services/billing/autumn-http"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"

export interface SecurityProductAccessApi {
	/** Never fails: a plan that cannot be read is no plan for that call, and only the flag counts. */
	readonly enabled: (orgId: OrgId) => Effect.Effect<boolean>
}

/** The access check over a plan read; the flag is asked first, so a flagged org never reads billing. */
const makeAccess = (planCarriesProduct: (orgId: OrgId) => Effect.Effect<boolean>) =>
	Effect.gen(function* () {
		const featureFlags = yield* OrganizationFeatureFlagsService
		const enabled = Effect.fn("SecurityProductAccess.enabled")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const flags = yield* featureFlags.flags(orgId)
			if (flags.securityPosture) {
				yield* Effect.annotateCurrentSpan("maple.security_product.source", "flag")
				return true
			}
			const entitled = yield* planCarriesProduct(orgId)
			yield* Effect.annotateCurrentSpan("maple.security_product.source", entitled ? "plan" : "none")
			return entitled
		})
		return { enabled } satisfies SecurityProductAccessApi
	})

export class SecurityProductAccess extends Context.Service<SecurityProductAccess, SecurityProductAccessApi>()(
	"@maple/backend/services/security/SecurityProductAccess",
	{
		make: Effect.gen(function* () {
			const edgeCache = yield* EdgeCacheService
			const autumn = yield* AutumnClient
			const billingCustomers = yield* BillingCustomerResolver
			// A member org holds the plan through the org that pays for it. No billing (self-hosted,
			// local dev) sells no plan, so only the flag counts there.
			const planCarriesProduct = (orgId: OrgId): Effect.Effect<boolean> =>
				billingCustomers.customerFor(orgId).pipe(
					Effect.flatMap((customerId) => readCustomerCached(edgeCache, autumn, customerId)),
					Effect.flatMap(({ result }) => ensureOk(result)),
					Effect.map((customer) => customerHasFlag(customer, SECURITY_PRODUCT_FEATURE_ID)),
					Effect.catchTags({
						"@maple/http/errors/BillingNotConfiguredError": () => Effect.succeed(false),
						"@maple/http/errors/BillingUpstreamError": (error) =>
							Effect.logWarning("Could not read the security product entitlement").pipe(
								Effect.annotateLogs({ orgId, error: error.message }),
								Effect.as(false),
							),
						"@maple/http/errors/BillingAccountPersistenceError": (error) =>
							Effect.logWarning("Could not read the security product entitlement").pipe(
								Effect.annotateLogs({ orgId, error: error.message }),
								Effect.as(false),
							),
					}),
				)
			return yield* makeAccess(planCarriesProduct)
		}),
	},
) {
	/** `Env`, `Database` and `EdgeCacheService` come from the app root. */
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				AutumnClient.layer,
				BillingCustomerResolver.layer,
				OrganizationFeatureFlagsService.layer,
			),
		),
	)

	/** The flag from the given `OrganizationFeatureFlagsService`, and a plan for the orgs `entitled` names; for tests. */
	static readonly withPlans = (entitled: (orgId: OrgId) => boolean = () => false) =>
		Layer.effect(
			this,
			makeAccess((orgId) => Effect.succeed(entitled(orgId))),
		)
}
