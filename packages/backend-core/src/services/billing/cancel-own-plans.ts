import { BillingCustomer, type OrgId } from "@maple/domain/http"
import { Array as Arr, Effect, Option } from "effect"
import { classifyAutumn, decodeUpstream, ensureOk } from "./autumn-client"
import type { AutumnClientApi, AutumnPlanCancel } from "./autumn-http"
import { ownBillingCustomer } from "./billing-customer"

/**
 * Stops the org's own plans, never its billing org's: a running one at the end of the period it paid
 * for, a scheduled one before it starts. One Autumn call, so a failure cancels nothing, and a retry
 * skips plans already cancelled. Without an Autumn key there is no plan to cancel.
 */
export const cancelOwnPlans = Effect.fn("Billing.cancelOwnPlans")(function* (
	autumn: Pick<AutumnClientApi, "getOrCreateCustomer" | "cancelPlans">,
	orgId: OrgId,
) {
	yield* Effect.annotateCurrentSpan({ orgId })
	const read = yield* autumn.getOrCreateCustomer(ownBillingCustomer(orgId), { expand: [] }).pipe(
		Effect.asSome,
		// Only the missing key: `ensureOk` reports a rejected one under the same tag, and that must fail.
		Effect.catchTag("@maple/http/errors/BillingNotConfiguredError", () => Effect.succeedNone),
	)
	if (Option.isNone(read)) return
	const customer = yield* ensureOk(read.value).pipe(
		Effect.flatMap((response) => decodeUpstream(BillingCustomer, response)),
	)
	const cancels = Arr.flatMap(customer.subscriptions, (sub): ReadonlyArray<AutumnPlanCancel> => {
		// An auto-enabled free plan is Autumn's default, not something the org bought.
		if (sub.autoEnable === true || sub.canceledAt != null) return []
		if (sub.status === "scheduled") return [{ planId: sub.planId, action: "cancel_immediately" }]
		return sub.status === "active" || sub.status === "trialing"
			? [{ planId: sub.planId, action: "cancel_end_of_cycle" }]
			: []
	})
	yield* Effect.annotateCurrentSpan({
		"maple.billing.cancelled_plans": Arr.join(
			Arr.map(cancels, (cancel) => cancel.planId),
			",",
		),
	})
	if (cancels.length === 0) return
	yield* autumn
		.cancelPlans(ownBillingCustomer(orgId), cancels)
		.pipe(Effect.flatMap(classifyAutumn), Effect.asVoid)
})
