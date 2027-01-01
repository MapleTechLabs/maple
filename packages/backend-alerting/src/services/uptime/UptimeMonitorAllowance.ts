/**
 * How many uptime monitors an org's plan allows, and the Autumn meter that counts them. The
 * `uptime_monitors` feature is continuous use: +1 on create, -1 on delete.
 */
import { UPTIME_MONITOR_OVERAGE_LABEL, UPTIME_MONITORS_FEATURE_ID } from "@maple/domain/billing"
import {
	BillingCustomer,
	type BillingCustomerId,
	UptimeMonitorLimitReachedError,
	UptimeMonitorPersistenceError,
} from "@maple/domain/http"
import type { UptimeMonitorId } from "@maple/primitives"
import { EdgeCacheService } from "@maple/cache"
import { Context, Effect, Layer, Option } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Env } from "@maple/backend-platform/Env"
import { readBillingConfig } from "@maple/backend-core/billing/config"
import { decodeUpstream, ensureOk, readCustomerCached } from "@maple/backend-core/billing/autumn-client"
import { AutumnClient } from "@maple/backend-core/billing/autumn-http"
import { trackFeatureUsage } from "@maple/backend-core/billing/autumn-tracker"
import { uptimeMonitorUsageKey } from "./uptime-monitor-removal"

/** The plan's monitor allowance; None when it has no cap (unlimited or overage allowed). */
export const uptimeMonitorLimit = (customer: BillingCustomer): Option.Option<number> => {
	const balance = customer.balances?.[UPTIME_MONITORS_FEATURE_ID]
	if (balance === undefined) return Option.some(0)
	if (balance.unlimited === true || balance.overageAllowed === true) return Option.none()
	return Option.some(balance.granted ?? 0)
}

/** The 402 a create past the plan's allowance fails with, in the words the API returns. */
export const limitReached = (limit: number) =>
	new UptimeMonitorLimitReachedError({
		message:
			limit === 0
				? "This organization's plan doesn't include uptime monitors."
				: `This organization already has ${limit} uptime monitors, all its plan includes. Add a card in Settings → Billing to pay ${UPTIME_MONITOR_OVERAGE_LABEL} a month for each one past ${limit}, or delete one.`,
		limit,
	})

/** Succeeds when an org holding `existing` monitors may create one more under `limit`. */
export const ensureWithinLimit = (
	limit: Option.Option<number>,
	existing: number,
): Effect.Effect<void, UptimeMonitorLimitReachedError> =>
	Option.isSome(limit) && existing >= limit.value ? Effect.fail(limitReached(limit.value)) : Effect.void

export interface UptimeMonitorAllowanceApi {
	/**
	 * The monitor cap of `customerId`'s plan, None when uncapped: the payer read under the shared
	 * link lock, so the cap and the pool it is counted against agree. Check with `ensureWithinLimit`.
	 */
	readonly limit: (
		customerId: BillingCustomerId,
	) => Effect.Effect<Option.Option<number>, UptimeMonitorPersistenceError>
	/**
	 * Meters a created (+1) or deleted (-1) monitor to `customerId`, the payer read inside the write's
	 * transaction under the shared link lock. Never fails: a dropped event is logged.
	 */
	readonly track: (
		customerId: BillingCustomerId,
		monitorId: UptimeMonitorId,
		delta: 1 | -1,
	) => Effect.Effect<void>
}

export class UptimeMonitorAllowance extends Context.Service<
	UptimeMonitorAllowance,
	UptimeMonitorAllowanceApi
>()("@maple/backend/services/uptime/UptimeMonitorAllowance", {
	make: Effect.gen(function* () {
		const env = yield* Env
		const billing = yield* readBillingConfig
		const edgeCache = yield* EdgeCacheService
		const autumn = yield* AutumnClient
		const httpClient = yield* HttpClient.HttpClient
		// Maple's own org and deployments without billing (self-hosted, local dev) are uncapped.
		const unmetered = (customerId: BillingCustomerId) =>
			customerId === env.MAPLE_DEFAULT_ORG_ID || Option.isNone(billing.AUTUMN_SECRET_KEY)

		const limit: UptimeMonitorAllowanceApi["limit"] = Effect.fn("UptimeMonitorAllowance.limit")(
			function* (customerId) {
				if (unmetered(customerId)) return Option.none<number>()
				const cap = yield* readCustomerCached(edgeCache, autumn, customerId).pipe(
					Effect.flatMap(({ result }) => ensureOk(result)),
					Effect.flatMap((body) => decodeUpstream(BillingCustomer, body)),
					// With a key configured, billing being down is an outage, not a free plan.
					Effect.mapBoth({
						onSuccess: uptimeMonitorLimit,
						onFailure: (error) =>
							new UptimeMonitorPersistenceError({
								message: `Could not read the plan's uptime monitor allowance: ${error.message}`,
								cause: error,
							}),
					}),
				)
				yield* Effect.annotateCurrentSpan(
					"maple.uptime.monitor_limit",
					Option.getOrElse(cap, () => -1),
				)
				return cap
			},
		)

		const track: UptimeMonitorAllowanceApi["track"] = (customerId, monitorId, delta) =>
			trackFeatureUsage({
				customerId,
				featureId: UPTIME_MONITORS_FEATURE_ID,
				value: delta,
				idempotencyKey: uptimeMonitorUsageKey(monitorId, delta),
			}).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))

		return { limit, track } satisfies UptimeMonitorAllowanceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(AutumnClient.layer, FetchHttpClient.layer)),
	)

	/** No cap and no meter, for tests and harnesses. */
	static readonly unmetered = Layer.succeed(this, {
		limit: () => Effect.succeed(Option.none<number>()),
		track: () => Effect.void,
	})
}
