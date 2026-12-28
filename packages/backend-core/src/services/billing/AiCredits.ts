/**
 * Whether an org may spend AI credits on new work: audits, chat, investigations, PR reviews, the bot.
 * Autumn enforces a spend limit only by not deducting past it, so Maple refuses the work itself
 * once the org is out of credits or at its paid-overage cap.
 */
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { AI_CREDITS_FEATURE_ID, aiCardGateOf } from "@maple/domain/billing"
import { BillingCustomer } from "@maple/domain/http"
import type { OrgId } from "@maple/primitives"
import { EdgeCacheService } from "@maple/cache"
import { DateTime, Number as Num, Array as Arr, Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { Env } from "@maple/backend-platform/Env"
import { readBillingConfig } from "./config"
import {
	decodeUpstream,
	ensureOk,
	readCustomerCached,
	readCustomerFresh,
} from "@maple/backend-core/billing/autumn-client"
import { AutumnClient, type AutumnResult } from "@maple/backend-core/billing/autumn-http"
import { OrgOpenRouterKeyService } from "@maple/backend-core/org/OrgOpenRouterKeyService"

/** Billing could not say what the org's plan includes; each caller decides whether to run anyway. */
export class AiCreditsUnavailable extends Schema.TaggedError<AiCreditsUnavailable>()(
	"@maple/backend/billing/AiCreditsUnavailable",
	{ message: Schema.String },
) {}

export const AiCreditsRefusal = Schema.Literals(["card_required", "no_credits", "used_up", "cap_reached"])
export type AiCreditsRefusal = typeof AiCreditsRefusal.Type

/**
 * The org may not spend AI credits: it holds no paid plan yet (the no-card trial, or none), its plan
 * includes none (both `resetsAt` null), it spent them with no overage allowed, or its paid overage
 * reached the cap an admin set. `resetsAt` is epoch ms.
 */
export class AiCreditsExhausted extends Schema.TaggedError<AiCreditsExhausted>()(
	"@maple/backend/billing/AiCreditsExhausted",
	{ message: Schema.String, reason: AiCreditsRefusal, resetsAt: Schema.NullOr(Schema.Number) },
) {}

/** When spent credits come back: the balance's own reset, else the plan's cycle, else the UTC month. */
const creditsResetAt = (customer: BillingCustomer, nextResetAt: number | null | undefined, nowMs: number) => {
	if (nextResetAt != null) return nextResetAt
	const cycleEnd = Option.flatMap(
		Arr.findFirst(
			customer.subscriptions,
			(sub) => sub.addOn !== true && sub.currentPeriodEnd != null && sub.currentPeriodEnd > nowMs,
		),
		(sub) => Option.fromNullishOr(sub.currentPeriodEnd),
	)
	if (Option.isSome(cycleEnd)) return cycleEnd.value
	const now = DateTime.toDateUtc(DateTime.makeUnsafe(nowMs))
	return Date.UTC(now.getUTCFullYear(), Num.increment(now.getUTCMonth()), 1)
}

/** The overage an admin allows past the grant, in credits; None when nothing caps it. */
const overageCap = (customer: BillingCustomer): Option.Option<number> =>
	Arr.findFirst(
		customer.billingControls?.spendLimits ?? [],
		(limit) =>
			limit.featureId === AI_CREDITS_FEATURE_ID &&
			limit.enabled &&
			// A percentage limit is not in credits; Maple writes absolute ones.
			(limit.limitType ?? "absolute") === "absolute" &&
			limit.overageLimit !== undefined,
	).pipe(Option.flatMap((limit) => Option.fromUndefinedOr(limit.overageLimit)))

/**
 * The credits the org can still spend this period, paid overage included; None when nothing caps
 * them. Only meaningful for a customer `missingAiCredits` lets through.
 */
export const aiCreditsLeft = (customer: BillingCustomer): Option.Option<number> => {
	const balance = customer.balances?.[AI_CREDITS_FEATURE_ID]
	if (balance === undefined || balance.unlimited === true) return Option.none()
	const granted = Num.ReducerMax.combine(0, balance.remaining ?? 0)
	if (balance.overageAllowed !== true) return Option.some(granted)
	const overage = Num.ReducerMax.combine(0, Num.subtract(balance.usage ?? 0, balance.granted ?? 0))
	return Option.map(overageCap(customer), (cap) =>
		Num.sum(granted, Num.ReducerMax.combine(0, Num.subtract(cap, overage))),
	)
}

export const missingAiCredits = (
	customer: BillingCustomer,
	nowMs: number,
): Option.Option<AiCreditsExhausted> => {
	// Before the balance: a trial or plan-less org must never fall through to "unmetered".
	const cardGate = aiCardGateOf(customer.subscriptions)
	if (Option.isSome(cardGate)) {
		return Option.some(
			new AiCreditsExhausted({
				message:
					cardGate.value === "trial"
						? "Maple AI starts once a card is on file. An admin can add one under Settings > Billing; nothing is charged until the free trial ends."
						: "Maple AI needs an active plan. An admin can subscribe under Settings > Billing.",
				reason: "card_required",
				resetsAt: null,
			}),
		)
	}
	const balance = customer.balances?.[AI_CREDITS_FEATURE_ID]
	if (balance === undefined) {
		return Option.some(
			new AiCreditsExhausted({
				message:
					"Maple's AI features run on AI credits or the organization's own OpenRouter key, and this organization has neither.",
				reason: "no_credits",
				resetsAt: null,
			}),
		)
	}
	if (balance.unlimited === true) return Option.none()
	if ((balance.remaining ?? 0) > 0) return Option.none()
	const resetsAt = creditsResetAt(customer, balance.nextResetAt, nowMs)
	if (balance.overageAllowed !== true) {
		return Option.some(
			new AiCreditsExhausted({
				message:
					"This organization has used all of its AI credits for this billing period. An admin can add more under Settings > Billing.",
				reason: "used_up",
				resetsAt,
			}),
		)
	}
	// Overage is billed up to the cap an admin set, in credits past the grant.
	const cap = overageCap(customer)
	if (Option.isNone(cap)) return Option.none()
	const overage = Num.subtract(balance.usage ?? 0, balance.granted ?? 0)
	if (overage < cap.value) return Option.none()
	return Option.some(
		new AiCreditsExhausted({
			message:
				"This organization has reached its AI spending cap for this billing period. An admin can raise it under Settings > Billing.",
			reason: "cap_reached",
			resetsAt,
		}),
	)
}

export interface AiCreditsApi {
	/**
	 * Succeeds when the org may spend AI credits. Maple's own org, unbilled deployments and orgs on
	 * their own OpenRouter key always may; pass `ownKey` when the caller already resolved the key.
	 */
	readonly ensure: (
		orgId: OrgId,
		options?: { readonly ownKey?: boolean },
	) => Effect.Effect<void, AiCreditsExhausted | AiCreditsUnavailable>
	/**
	 * `ensure`, answering how many credits (US dollars) the org may still spend; None when uncapped.
	 * `fresh` skips the cached balance, for a caller that spends while it asks; the cached one still
	 * answers when billing does not.
	 */
	readonly available: (
		orgId: OrgId,
		options?: { readonly ownKey?: boolean; readonly fresh?: boolean },
	) => Effect.Effect<Option.Option<number>, AiCreditsExhausted | AiCreditsUnavailable>
}

/** The service over one verdict: how many credits are left, or why there are none. */
export const aiCreditsFrom = (available: AiCreditsApi["available"]): AiCreditsApi => ({
	available,
	ensure: (orgId, options) => Effect.asVoid(available(orgId, options)),
})

export class AiCredits extends Context.Service<AiCredits, AiCreditsApi>()(
	"@maple/backend/services/billing/AiCredits",
	{
		make: Effect.gen(function* () {
			const env = yield* Env
			const billing = yield* readBillingConfig
			const edgeCache = yield* EdgeCacheService
			const autumn = yield* AutumnClient
			const billingCustomers = yield* BillingCustomerResolver
			const orgKeys = yield* OrgOpenRouterKeyService

			const available: AiCreditsApi["available"] = Effect.fn("AiCredits.ensure")(
				function* (orgId, options) {
					// Maple's own org is never metered, nor is a deployment without billing (self-hosted,
					// local dev). Unmetered is decided here, never from an error.
					if (orgId === env.MAPLE_DEFAULT_ORG_ID || Option.isNone(billing.AUTUMN_SECRET_KEY)) {
						return Option.none()
					}
					const ownKey =
						options?.ownKey ??
						(yield* orgKeys.resolveForRun(orgId).pipe(Effect.map(Option.isSome)))
					yield* Effect.annotateCurrentSpan("maple.llm.byok", ownKey)
					if (ownKey) return Option.none()
					const nowMs = yield* Clock.currentTimeMillis
					// A member org spends the credits of the org that pays for it.
					const { missing, left } = yield* billingCustomers.customerFor(orgId).pipe(
						Effect.flatMap((customerId) => {
							const fresh = readCustomerFresh(autumn, customerId)
							const judge = (result: AutumnResult) =>
								ensureOk(result).pipe(
									Effect.flatMap((body) => decodeUpstream(BillingCustomer, body)),
									Effect.map((customer) => ({
										missing: missingAiCredits(customer, nowMs),
										left: aiCreditsLeft(customer),
									})),
								)
							const cached = readCustomerCached(edgeCache, autumn, customerId).pipe(
								Effect.flatMap(({ result, hit }) =>
									judge(result).pipe(
										// A cached refusal may predate a raised cap or a new plan: confirm it first.
										Effect.filterOrElse(
											(verdict) => !hit || Option.isNone(verdict.missing),
											() =>
												Effect.annotateCurrentSpan(
													"maple.ai_credits.rechecked",
													true,
												).pipe(Effect.andThen(fresh), Effect.flatMap(judge)),
										),
									),
								),
							)
							return options?.fresh === true
								? fresh.pipe(
										Effect.flatMap(judge),
										Effect.catch((error) =>
											Effect.logWarning(
												"Could not read AI credits fresh; using the cached balance",
											).pipe(
												Effect.annotateLogs({ orgId, error: error.message }),
												Effect.andThen(cached),
											),
										),
									)
								: cached
						}),
						Effect.catchTags({
							// With a key configured, a refused credential is an outage, not a free plan.
							"@maple/http/errors/BillingNotConfiguredError": (error) =>
								Effect.fail(new AiCreditsUnavailable({ message: error.message })),
							"@maple/http/errors/BillingUpstreamError": (error) =>
								Effect.fail(new AiCreditsUnavailable({ message: error.message })),
							"@maple/http/errors/BillingAccountPersistenceError": (error) =>
								Effect.fail(new AiCreditsUnavailable({ message: error.message })),
						}),
					)
					yield* Effect.annotateCurrentSpan("maple.ai_credits.allowed", Option.isNone(missing))
					if (Option.isSome(missing)) {
						yield* Effect.annotateCurrentSpan("maple.ai_credits.reason", missing.value.reason)
						return yield* missing.value
					}
					return left
				},
			)
			return aiCreditsFrom(available)
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(AutumnClient.layer, OrgOpenRouterKeyService.layer, BillingCustomerResolver.layer),
		),
	)

	/** Every org may spend, for tests and harnesses. */
	static readonly unmetered = Layer.succeed(
		this,
		aiCreditsFrom(() => Effect.succeedNone),
	)
}
