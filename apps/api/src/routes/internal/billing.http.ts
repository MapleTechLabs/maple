import { HttpApiBuilder } from "effect/http-api"
import { DateTime, Number as Num, Clock, Effect, Option, Schema, Array as Arr } from "effect"
import { EdgeCacheService, sharedAcrossPartitions } from "@maple/cache"
import {
	AttachResult,
	BillingAccountOrgUsage,
	BillingAccountUsageResponse,
	BillingConflictError,
	BillingCustomer,
	type BillingCustomerId,
	BillingForbiddenError,
	BillingInvoice,
	BillingInvoicesResponse,
	BillingRequestError,
	BillingUpstreamError,
	BillingUsage,
	CurrentTenant,
	CustomerPortalResult,
	DailySpendResponse,
	DailyVolume,
	MapleInternalApi,
	mergeSpendLimits,
	type OrgId,
	PreviewAttachResult,
} from "@maple/domain/http"
import {
	CUSTOMER_CACHE_BUCKET,
	classifyAutumn,
	decodeUpstream,
	ensureOk,
	readCustomerCached,
	readCustomerFresh,
	resolveAttachConflict,
	summariseSubscriptions,
} from "@maple/backend-core/billing/autumn-client"
import { AutumnClient, type AutumnResult } from "@maple/backend-core/billing/autumn-http"
import {
	AI_CREDIT_MODEL_PROPERTY,
	AI_CREDIT_SOURCE_PROPERTY,
	aiCreditUsageOf,
	AutumnGroupedAggregate,
} from "@maple/backend-core/billing/ai-credit-usage"
import {
	AI_CREDITS_FEATURE_ID,
	hasPlanHistory,
	STARTUP_PLAN_ID,
	startupTrialDays,
	TRIAL_DURATION_DAYS,
	TRIAL_PLAN_ID,
} from "@maple/domain/billing"
import { StripeClient } from "@maple/backend-core/billing/stripe-http"
import {
	ensureStripeCustomerId,
	failIfCustomerMissing,
	isAlreadyRemoved,
	readBillingProfile,
	readStripeCustomerId,
	unlinkedProfile,
} from "@maple/backend-core/billing/billing-profile"
import { forkRequestScoped } from "@maple/backend-platform/fork-request-scoped"
import { emitPlanStartedFromAttach } from "@maple/backend-core/billing/plan-events"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"
import * as Policy from "@maple/domain/policy"
import { DailySpendService } from "@maple/backend-core/billing/DailySpendService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { BillingOrgService } from "@maple/backend-core/billing/BillingOrgService"
import { PrReviewAnalyticsService } from "@maple/backend-pr-review/PrReviewAnalyticsService"
import { Env } from "@maple/backend-platform/Env"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { type CallbackOriginConfig, isTrustedCallbackOrigin } from "../../http/callback-origin"

const validateBillingRedirectUrl = (
	url: string | undefined,
	field: "successUrl" | "returnUrl",
	env: CallbackOriginConfig,
): Effect.Effect<void, BillingRequestError> => {
	if (url === undefined) return Effect.void
	const parsed = Option.liftThrowable(() => new URL(url))()
	if (
		Option.isNone(parsed) ||
		(parsed.value.protocol !== "https:" && parsed.value.protocol !== "http:") ||
		parsed.value.username.length > 0 ||
		parsed.value.password.length > 0 ||
		!isTrustedCallbackOrigin(parsed.value.origin, env)
	) {
		return Effect.fail(
			new BillingRequestError({
				message: `${field} must point to a trusted Maple app origin`,
				code: "invalid_redirect_url",
				upstreamStatus: 400,
			}),
		)
	}
	return Effect.void
}

// Pull the `invoices` array off a raw expanded `getOrCreateCustomer` response.
// Exported for tests. Autumn omits the key for a customer with no invoices, so
// an absent/null field decodes as an empty list rather than a 502.
export const decodeInvoices = (
	response: unknown,
): Effect.Effect<BillingInvoicesResponse, BillingUpstreamError> => {
	const invoices = (response as { invoices?: unknown } | null)?.invoices ?? []
	return decodeUpstream(Schema.Array(BillingInvoice), invoices).pipe(
		Effect.map((decoded) => new BillingInvoicesResponse({ invoices: decoded })),
	)
}

/**
 * The FULL billing cycle for the spend series. Prefers the active subscription's
 * period (an org billed on its own anniversary must not be charted on calendar
 * months), and falls back to the current calendar month for an org between
 * subscriptions — there's still usage to show.
 *
 * Deliberately NOT clamped to now: the chart's job is to show where this cycle is
 * headed, so the axis has to reach the day the bill closes.
 */
export const resolveCycleWindow = (
	customer: BillingCustomer,
	nowMs: number,
): { readonly startMs: number; readonly endMs: number; readonly nowMs: number } => {
	const active = Arr.findFirst(customer.subscriptions, (sub) => sub.status === "active")
	if (
		Option.isSome(active) &&
		active.value.currentPeriodStart != null &&
		active.value.currentPeriodEnd != null
	) {
		return { startMs: active.value.currentPeriodStart, endMs: active.value.currentPeriodEnd, nowMs }
	}
	const now = DateTime.toDateUtc(DateTime.makeUnsafe(nowMs))
	return {
		startMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
		// End of the calendar month, so a planless org still gets a full axis.
		endMs: Num.decrement(Date.UTC(now.getUTCFullYear(), Num.increment(now.getUTCMonth()), 1)),
		nowMs,
	}
}

/** One series for several orgs' daily volume, day by day. Every series spans the same cycle. */
export const sumDailySpend = (
	first: DailySpendResponse,
	rest: ReadonlyArray<DailySpendResponse>,
): DailySpendResponse =>
	new DailySpendResponse({
		cycleStart: first.cycleStart,
		cycleEnd: first.cycleEnd,
		days: Arr.map(first.days, (day, index) =>
			Arr.reduce(rest, day, (sum, other) => {
				const next = other.days[index]
				return next === undefined || next.date !== day.date
					? sum
					: new DailyVolume({
							date: day.date,
							logsGB: Num.sum(sum.logsGB, next.logsGB),
							tracesGB: Num.sum(sum.tracesGB, next.tracesGB),
							metricsGB: Num.sum(sum.metricsGB, next.metricsGB),
							profilesGB: Num.sum(sum.profilesGB ?? 0, next.profilesGB ?? 0),
							browserSessions: Num.sum(sum.browserSessions, next.browserSessions),
							productEvents: Num.sum(sum.productEvents ?? 0, next.productEvents ?? 0),
						})
			}),
		),
	})

const orgUsageTotals = (orgId: OrgId, spend: DailySpendResponse) =>
	new BillingAccountOrgUsage({
		orgId,
		logsGB: Arr.reduce(spend.days, 0, (sum, day) => Num.sum(sum, day.logsGB)),
		tracesGB: Arr.reduce(spend.days, 0, (sum, day) => Num.sum(sum, day.tracesGB)),
		metricsGB: Arr.reduce(spend.days, 0, (sum, day) => Num.sum(sum, day.metricsGB)),
		profilesGB: Arr.reduce(spend.days, 0, (sum, day) => Num.sum(sum, day.profilesGB ?? 0)),
		browserSessions: Arr.reduce(spend.days, 0, (sum, day) => Num.sum(sum, day.browserSessions)),
		productEvents: Arr.reduce(spend.days, 0, (sum, day) => Num.sum(sum, day.productEvents ?? 0)),
	})

// Only the email: the rest of a customer read is decoded where it is used.
const decodeCustomerEmail = Schema.decodeUnknownOption(
	Schema.Struct({ email: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
)

export const HttpBillingLive = HttpApiBuilder.group(MapleInternalApi, "billing", (handlers) =>
	Effect.gen(function* () {
		// Shared by every caller of the org, so never filed under a caller's cache partition.
		const edgeCache = yield* Effect.map(EdgeCacheService, sharedAcrossPartitions)
		const dailySpend = yield* DailySpendService
		const autumn = yield* AutumnClient
		const codeReviews = yield* PrReviewAnalyticsService
		const stripe = yield* StripeClient
		const productEvents = yield* ProductEventsService
		const organizations = yield* OrganizationService
		const auth = yield* AuthService
		const billingCustomers = yield* BillingCustomerResolver
		const billingOrgs = yield* BillingOrgService
		const env = yield* Env

		// Invalidate on any 2xx, matching `ensureOk` — otherwise a 201/204 from
		// attach/openCustomerPortal would decode as success yet leave the stale
		// cached customer in place for up to the TTL.
		const invalidateCustomer = (customerId: BillingCustomerId, result: AutumnResult) =>
			result.statusCode >= 200 && result.statusCode < 300
				? edgeCache.invalidate({ bucket: CUSTOMER_CACHE_BUCKET, key: customerId })
				: Effect.void

		// The customer this org reads its plan from: its billing org's, for a member.
		const readCustomer = (orgId: OrgId) =>
			Effect.gen(function* () {
				const customerId = yield* billingCustomers.customerFor(orgId)
				// Expands the customer's OWN plan (a custom or grandfathered plan's only source of its
				// real price) and `trials_used` (an ended no-card trial's only trace).
				const cached = yield* readCustomerCached(edgeCache, autumn, customerId)
				return { customerId, ...cached }
			})

		// The acting member's verified email, for a customer that has none. Only Stripe
		// Checkout fills one in, so a no-card trial otherwise never gets an email. Never
		// replaces an existing email, and an unreadable customer counts as having one.
		const missingEmailFor = (customerId: BillingCustomerId, userId: string) =>
			Effect.gen(function* () {
				const { result } = yield* readCustomerCached(edgeCache, autumn, customerId)
				if (result.statusCode !== 200) return undefined
				const current = decodeCustomerEmail(result.response).pipe(
					Option.flatMap((customer) => Option.fromNullishOr(customer.email)),
					Option.filter((email) => email.length > 0),
				)
				if (Option.isSome(current)) return undefined
				return (yield* auth.getVerifiedPrimaryEmail(userId)) ?? undefined
			})

		// Autumn names an unnamed customer after whoever pays at checkout, so the org's
		// billing showed up under a person. Stamp the org name (and an email, above) on
		// first; best-effort, a hiccup here must never block a checkout or the portal.
		const identifyCustomer = Effect.fn("HttpBilling.identifyCustomer")(
			function* (orgId: OrgId, userId: string, customerId: BillingCustomerId) {
				const [org, email] = yield* Effect.all(
					[organizations.retrieve(orgId), missingEmailFor(customerId, userId)],
					{ concurrency: "unbounded" },
				)
				const identity = {
					...(org.name ? { name: org.name } : undefined),
					...Option.match(Option.fromUndefinedOr(email), {
						onNone: () => undefined,
						onSome: (email) => ({ email }),
					}),
				}
				yield* Effect.annotateCurrentSpan({ "maple.billing.customer_email_set": email !== undefined })
				if (identity.name === undefined && identity.email === undefined) return
				const updated = yield* autumn.updateCustomerIdentity(customerId, identity)
				// No customer yet (a 404 from the update): create it already identified,
				// or attach would create it bare.
				const result =
					updated.statusCode === 404
						? yield* autumn.getOrCreateCustomer(customerId, {
								expand: [],
								customerData: identity,
							})
						: updated
				yield* ensureOk(result)
			},
			// Runs ahead of the Subscribe click's checkout, where a stall reads as a failed payment.
			Effect.timeout("3 seconds"),
			Effect.catch((error) => Effect.logWarning("Failed to identify Autumn customer", error)),
		)

		// The trial an attach carries (`trialDays`; `undefined` keeps the plan's own), or `isHeld`
		// for a trial already running (a double click). The no-card trial is once per org, read
		// from Autumn's `trials_used` too, so it holds even if an ended trial's row is gone.
		const trialTermsFor = Effect.fn("HttpBilling.trialTermsFor")(function* (
			customerId: BillingCustomerId,
			planId: string,
		) {
			const planTerms = { isHeld: false, trialDays: undefined }
			if (planId !== TRIAL_PLAN_ID && planId !== STARTUP_PLAN_ID) return planTerms
			const read = yield* autumn.getOrCreateCustomer(customerId, { expand: ["trials_used"] })
			const response = yield* ensureOk(read)
			const { subscriptions, trialsUsed } = yield* decodeUpstream(BillingCustomer, response)
			if (planId === STARTUP_PLAN_ID) {
				const now = yield* Clock.currentTimeMillis
				const carried = startupTrialDays(subscriptions, trialsUsed, now)
				// An org that never held a plan or a trial gets the trial as a card trial: Startup
				// no longer has one of its own, and the trial is still once per org.
				const isFirstPlan = !hasPlanHistory(subscriptions, trialsUsed)
				return {
					isHeld: false,
					trialDays: carried === undefined && isFirstPlan ? TRIAL_DURATION_DAYS : carried,
				}
			}
			if (Arr.some(subscriptions, (sub) => sub.planId === TRIAL_PLAN_ID && sub.status === "active"))
				return { isHeld: true, trialDays: undefined }
			if (!hasPlanHistory(subscriptions, trialsUsed)) return planTerms
			return yield* new BillingConflictError({
				message: "This organization has already had its free trial.",
				code: "trial_already_used",
				upstreamStatus: 409,
			})
		})

		// The billing-details writes share one preamble: admins only, and a Stripe
		// customer to write to (created through Autumn on first use).
		const stripeCustomerForWrite = (tenant: CurrentTenant.TenantSchema) =>
			Effect.gen(function* () {
				yield* Policy.check(
					tenant.permissions,
					"billing:manage",
					(denial) => new BillingForbiddenError({ message: denial.message }),
				)
				yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
				const customerId = yield* billingCustomers.requireOwnBilling(tenant.orgId)
				return yield* ensureStripeCustomerId(edgeCache, autumn, customerId)
			})

		return (
			handlers
				.handle("getCustomer", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const { customerId, result, hit } = yield* readCustomer(tenant.orgId)
						yield* Effect.annotateCurrentSpan({
							orgId: tenant.orgId,
							"maple.billing.customer_id": customerId,
							"cache.hit": hit,
							// The plan gate is derived from these rows; without them a
							// wrongly-gated org can only be diagnosed by asking the customer
							// to open devtools.
							...summariseSubscriptions(result.response),
						})
						const response = yield* ensureOk(result)
						return yield* decodeUpstream(BillingCustomer, response)
					}),
				)
				.handle("getUsage", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// The window is the subscription's own period, same as the spend
						// chart. Autumn's named `1bc` range looks BACKWARD one cycle-length
						// from now rather than forward from the reset, so mid-cycle it
						// folded most of the previous cycle into "this cycle's usage".
						const { customerId, result: customerResult } = yield* readCustomer(tenant.orgId)
						const okCustomer = yield* ensureOk(customerResult)
						const customer = yield* decodeUpstream(BillingCustomer, okCustomer)
						const now = yield* Clock.currentTimeMillis
						const cycle = resolveCycleWindow(customer, now)
						yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
						const result = yield* autumn.aggregateEvents(customerId, {
							featureId: query.featureId,
							customRange: { start: cycle.startMs, end: cycle.endMs },
						})
						const response = yield* ensureOk(result)
						return yield* decodeUpstream(BillingUsage, response)
					}),
				)
				.handle("getAiCreditUsage", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const { customerId, result: customerResult } = yield* readCustomer(tenant.orgId)
						const customer = yield* ensureOk(customerResult).pipe(
							Effect.flatMap((body) => decodeUpstream(BillingCustomer, body)),
						)
						const now = yield* Clock.currentTimeMillis
						const cycle = resolveCycleWindow(customer, now)
						yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
						const customRange = { start: cycle.startMs, end: cycle.endMs }
						const grouped = (groupBy: string) =>
							autumn
								.aggregateEvents(customerId, {
									featureId: AI_CREDITS_FEATURE_ID,
									customRange,
									groupBy,
								})
								.pipe(
									Effect.flatMap(ensureOk),
									Effect.flatMap((body) => decodeUpstream(AutumnGroupedAggregate, body)),
								)
						const [bySource, byModel, codeReview] = yield* Effect.all(
							[
								grouped(AI_CREDIT_SOURCE_PROPERTY),
								// The model split and the code review breakdown are extra detail: a failed or slow
								// read drops that part, never the spend.
								grouped(AI_CREDIT_MODEL_PROPERTY).pipe(
									Effect.catch((error) =>
										Effect.logWarning("Could not read AI credits by model").pipe(
											Effect.annotateLogs({
												orgId: tenant.orgId,
												error: String(error),
											}),
											Effect.as(AutumnGroupedAggregate.make({ list: [] })),
										),
									),
								),
								// The bill is the paying org's and its members', so the breakdown covers them all,
								// whichever of them is looking.
								billingCustomers.billingOrgId(tenant.orgId).pipe(
									Effect.flatMap((payer) =>
										billingOrgs
											.members(payer)
											.pipe(
												Effect.flatMap((members) =>
													codeReviews.spend(
														[
															payer,
															...Arr.map(members, (member) => member.orgId),
														],
														customRange,
													),
												),
											),
									),
									Effect.map((spend) => (spend.reviews > 0 ? spend : null)),
									Effect.timeoutOrElse({
										duration: "5 seconds",
										orElse: () => Effect.succeed(null),
									}),
									Effect.catch((error) =>
										Effect.logWarning("Could not read code review spend").pipe(
											Effect.annotateLogs({
												orgId: tenant.orgId,
												error: error.message,
											}),
											Effect.as(null),
										),
									),
								),
							],
							{ concurrency: "unbounded" },
						)
						return aiCreditUsageOf(customRange, bySource, byModel, codeReview)
					}),
				)
				// Invoices ride along on getOrCreateCustomer via `expand`, but through a
				// dedicated endpoint (not the cached hot-path customer read): the customer
				// atom is fetched on every page and edge-cached 5 min, while the invoice
				// list is a settings-only read where an "open" invoice must show promptly.
				.handle("listInvoices", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const customerId = yield* billingCustomers.requireOwnBilling(tenant.orgId)
						const result = yield* autumn.getOrCreateCustomer(customerId, {
							expand: ["invoices"],
						})
						yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
						const response = yield* ensureOk(result)
						return yield* decodeInvoices(response)
					}),
				)
				.handle("getDailySpend", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// Billing managers see what they pay for; telemetry readers see their volume.
						if (!Policy.can(tenant.permissions, "telemetry:read")) {
							yield* Policy.check(
								tenant.permissions,
								"billing:manage",
								(denial) => new BillingForbiddenError({ message: denial.message }),
							)
						}
						// The cycle window comes from the subscription, not the calendar:
						// an org that subscribed mid-month is billed on its own anniversary
						// and a calendar-month chart would disagree with the invoice.
						const { result } = yield* readCustomer(tenant.orgId)
						const response = yield* ensureOk(result)
						const customer = yield* decodeUpstream(BillingCustomer, response)
						const now = yield* Clock.currentTimeMillis
						const cycle = resolveCycleWindow(customer, now)
						yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
						// A billing org's invoice carries its members' usage, so its chart does too.
						const members = yield* billingOrgs.members(tenant.orgId)
						if (members.length === 0) return yield* dailySpend.get(tenant, cycle)
						const [own, memberSeries] = yield* Effect.all(
							[
								dailySpend.get(tenant, cycle),
								Effect.forEach(
									members,
									(member) =>
										dailySpend.get(
											systemTenant(member.orgId, ALERTING_SYSTEM_USER_ID),
											cycle,
										),
									{
										concurrency: 4,
									},
								),
							],
							{ concurrency: "unbounded" },
						)
						return sumDailySpend(own, memberSeries)
					}),
				)
				.handle("updateBillingControls", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* Policy.check(
							tenant.permissions,
							"billing:manage",
							(denial) =>
								new BillingForbiddenError({
									message: denial.message,
								}),
						)
						yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
						const customerId = yield* billingCustomers.requireOwnBilling(tenant.orgId)
						// Read uncached: the merge must start from the caps Autumn holds now,
						// or a stale copy would resurrect a cap that was just removed.
						const current = yield* autumn.getOrCreateCustomer(customerId, { expand: [] }).pipe(
							Effect.flatMap(ensureOk),
							Effect.flatMap((response) => decodeUpstream(BillingCustomer, response)),
						)
						const result = yield* autumn.updateCustomerBillingControls(customerId, {
							spendLimits: mergeSpendLimits(
								current.billingControls?.spendLimits ?? [],
								payload.spendLimits,
							),
							...Option.match(Option.fromUndefinedOr(payload.usageAlerts), {
								onNone: () => undefined,
								onSome: (usageAlerts) => ({ usageAlerts }),
							}),
						})
						// Caller input: a rejected control is about what THEY asked for, so
						// the classified 4xx survives to the client instead of a blanket 502.
						yield* classifyAutumn(result)
						yield* invalidateCustomer(customerId, result)
						const refreshed = yield* readCustomerFresh(autumn, customerId)
						return yield* ensureOk(refreshed).pipe(
							Effect.flatMap((response) => decodeUpstream(BillingCustomer, response)),
						)
					}),
				)
				.handle("attach", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// Starting or changing a plan is an org-wide spend decision, so
						// it is gated like every other billing write in this group.
						yield* Policy.check(
							tenant.permissions,
							"billing:manage",
							(denial) =>
								new BillingForbiddenError({
									message: denial.message,
								}),
						)
						// `/v1/billing.attach` carries no identity fields in Autumn 2.3.0, so
						// the org name and email go on through `identifyCustomer` beforehand.
						yield* Effect.annotateCurrentSpan({
							orgId: tenant.orgId,
							"maple.billing.plan_id": payload.planId,
						})
						const customerId = yield* billingCustomers.requireOwnBilling(tenant.orgId)
						yield* validateBillingRedirectUrl(payload.successUrl, "successUrl", env)
						yield* identifyCustomer(tenant.orgId, tenant.userId, customerId)
						const { isHeld, trialDays } = yield* trialTermsFor(customerId, payload.planId)
						yield* Effect.annotateCurrentSpan({
							"maple.billing.trial_days": trialDays === undefined ? "plan" : String(trialDays),
						})
						if (isHeld) return new AttachResult({})
						const attempt = yield* autumn.attach(customerId, {
							planId: payload.planId,
							successUrl: payload.successUrl,
							trialDays,
						})
						// An Autumn env without the trial plan yet (the rollout window): a card trial of the
						// same length, stated here rather than left to Startup's config, which drops its own.
						const isTrialMissing = payload.planId === TRIAL_PLAN_ID && attempt.statusCode === 404
						yield* Effect.annotateCurrentSpan({ "maple.billing.trial_missing": isTrialMissing })
						const attachedPlanId = isTrialMissing ? STARTUP_PLAN_ID : payload.planId
						const result = isTrialMissing
							? yield* autumn.attach(customerId, {
									planId: attachedPlanId,
									successUrl: payload.successUrl,
									trialDays: TRIAL_DURATION_DAYS,
								})
							: attempt
						const response = yield* classifyAutumn(result).pipe(
							Effect.catchTag(
								"@maple/http/errors/BillingConflictError",
								// A conflict is what a double-click produces: the first attach
								// succeeded, the page sat on the old DOM while the browser
								// navigated to Stripe, and the customer clicked again. Autumn
								// answers 409, which we used to launder into a 502 and show as
								// "Something went wrong. Please try again." — telling someone
								// who had just paid that their purchase had failed.
								//
								// Re-read rather than assume: 409 is not exclusively
								// already-attached. Only when the customer genuinely holds the
								// plan is this a success; any other conflict still surfaces.
								(conflict) =>
									resolveAttachConflict(
										readCustomerFresh(autumn, customerId),
										attachedPlanId,
										conflict,
									),
							),
						)
						yield* invalidateCustomer(customerId, result)
						const attached = yield* decodeUpstream(AttachResult, response)
						// Inline (no-redirect) plan start; the Autumn webhook covers the
						// Stripe-checkout path. Never fails the request.
						//
						// FORKED, unlike the webhook receivers: this is the Subscribe
						// click, the one request where a stall reads as a failed payment,
						// and `track` is a bounded-but-not-free POST to the ingest
						// gateway. `forkRequestScoped` means a gateway that answers
						// normally still gets the event (the fiber finishes long before
						// the response is written) while a stalled one is interrupted at
						// the response instead of holding the user. Losing it there costs
						// nothing durable: this emit is the low-latency COMPLEMENT and the
						// `billing.updated` webhook is the authoritative `plan_started`.
						yield* forkRequestScoped(
							emitPlanStartedFromAttach(productEvents, {
								orgId: tenant.orgId,
								userId: tenant.userId,
								// The plan actually attached: Startup when the rollout fallback ran.
								planId: attachedPlanId,
								result: attached,
							}),
						)
						return attached
					}),
				)
				.handle("previewAttach", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const customerId = yield* billingCustomers.requireOwnBilling(tenant.orgId)
						const result = yield* autumn.previewAttach(customerId, {
							planId: payload.planId,
						})
						// Caller input (a plan id): keep the classified rejection.
						const response = yield* classifyAutumn(result)
						return yield* decodeUpstream(PreviewAttachResult, response)
					}),
				)
				.handle("openCustomerPortal", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// The Stripe portal can cancel the subscription and exposes the
						// payment methods and invoice history — admin-only, like the
						// billing-details writes it overlaps with.
						yield* Policy.check(
							tenant.permissions,
							"billing:manage",
							(denial) =>
								new BillingForbiddenError({
									message: denial.message,
								}),
						)
						const customerId = yield* billingCustomers.requireOwnBilling(tenant.orgId)
						yield* validateBillingRedirectUrl(payload.returnUrl, "returnUrl", env)
						yield* identifyCustomer(tenant.orgId, tenant.userId, customerId)
						const result = yield* autumn.openCustomerPortal(customerId, {
							returnUrl: payload.returnUrl,
						})
						const response = yield* ensureOk(result)
						yield* invalidateCustomer(customerId, result)
						return yield* decodeUpstream(CustomerPortalResult, response)
					}),
				)
				.handle("getBillingProfile", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
						const customerId = yield* billingCustomers.requireOwnBilling(tenant.orgId)
						const stripeCustomerId = yield* readStripeCustomerId(edgeCache, autumn, customerId)
						yield* Effect.annotateCurrentSpan({
							"maple.billing.stripe_linked": Option.isSome(stripeCustomerId),
						})
						if (Option.isNone(stripeCustomerId)) return unlinkedProfile()
						return yield* readBillingProfile(stripe, stripeCustomerId.value)
					}),
				)
				.handle("updateBillingProfile", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const stripeCustomerId = yield* stripeCustomerForWrite(tenant)
						const result = yield* stripe.updateCustomer(stripeCustomerId, {
							...Option.match(Option.fromUndefinedOr(payload.name), {
								onNone: () => undefined,
								onSome: (name) => ({ name }),
							}),
							...Option.match(Option.fromUndefinedOr(payload.address), {
								onNone: () => undefined,
								onSome: (address) => ({ address }),
							}),
						})
						yield* failIfCustomerMissing(result)
						// Caller input: Stripe's rejection (a bad country code, say) is about
						// what THEY sent, so the classified 4xx survives to the client.
						yield* classifyAutumn(result)
						return yield* readBillingProfile(stripe, stripeCustomerId)
					}),
				)
				.handle("addBillingTaxId", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const stripeCustomerId = yield* stripeCustomerForWrite(tenant)
						// The type is a catalog identifier; the value is customer data and
						// stays off the span.
						yield* Effect.annotateCurrentSpan({ "maple.billing.tax_id_type": payload.type })
						const result = yield* stripe.createTaxId(stripeCustomerId, {
							type: payload.type,
							value: payload.value,
						})
						yield* failIfCustomerMissing(result)
						// `tax_id_invalid` lands here with Stripe's own wording, which is the
						// only place the format expectation is spelled out.
						yield* classifyAutumn(result)
						return yield* readBillingProfile(stripe, stripeCustomerId)
					}),
				)
				.handle("removeBillingTaxId", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const stripeCustomerId = yield* stripeCustomerForWrite(tenant)
						const result = yield* stripe.deleteTaxId(stripeCustomerId, params.taxIdId)
						if (!isAlreadyRemoved(result)) yield* classifyAutumn(result)
						return yield* readBillingProfile(stripe, stripeCustomerId)
					}),
				)
				.handle("getBillingAccount", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
						return yield* billingOrgs.account(tenant.orgId)
					}),
				)
				.handle("getBillingAccountUsage", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// Billing managers see what they pay for; full telemetry readers see org volume.
						// Namespace-scoped roles hold `telemetry:read_scoped`, not `telemetry:read` or
						// `billing:manage`, so they cannot read usage across the billing org or its members.
						if (!Policy.can(tenant.permissions, "telemetry:read")) {
							yield* Policy.check(
								tenant.permissions,
								"billing:manage",
								(denial) => new BillingForbiddenError({ message: denial.message }),
							)
						}
						// Volume per org for the billing org's own page; a member sees billing there.
						const customerId = yield* billingCustomers.requireOwnBilling(tenant.orgId).pipe(
							Effect.catchTag("@maple/http/errors/BillingManagedByBillingOrgError", () =>
								Effect.fail(
									new BillingForbiddenError({
										message:
											"Usage per organization is shown to the organization that pays",
									}),
								),
							),
						)
						const { result } = yield* readCustomerCached(edgeCache, autumn, customerId)
						const okCustomer = yield* ensureOk(result)
						const customer = yield* decodeUpstream(BillingCustomer, okCustomer)
						const now = yield* Clock.currentTimeMillis
						const cycle = resolveCycleWindow(customer, now)
						const members = yield* billingOrgs.members(tenant.orgId)
						yield* Effect.annotateCurrentSpan({
							orgId: tenant.orgId,
							"maple.billing.member_count": members.length,
						})
						const orgs = yield* Effect.forEach(
							[
								tenant,
								...Arr.map(members, (member) =>
									systemTenant(member.orgId, ALERTING_SYSTEM_USER_ID),
								),
							],
							(orgTenant) =>
								dailySpend
									.get(orgTenant, cycle)
									.pipe(Effect.map((spend) => orgUsageTotals(orgTenant.orgId, spend))),
							{ concurrency: 4 },
						)
						return new BillingAccountUsageResponse({
							cycleStartMs: cycle.startMs,
							cycleEndMs: cycle.endMs,
							orgs,
						})
					}),
				)
				.handle("linkBillingOrg", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* billingOrgs.link({
							orgId: tenant.orgId,
							userId: tenant.userId,
							permissions: tenant.permissions,
							billingOrgId: payload.billingOrgId,
						})
					}),
				)
				.handle("unlinkBillingOrg", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* billingOrgs.unlink({
							orgId: tenant.orgId,
							permissions: tenant.permissions,
							memberOrgId: params.orgId,
						})
					}),
				)
		)
	}),
)
