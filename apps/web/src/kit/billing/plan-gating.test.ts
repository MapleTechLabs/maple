import { describe, expect, it } from "vitest"
import { DateTime, Array as Arr } from "effect"
import {
	BillingBalance,
	BillingCustomer,
	BillingSubscription,
	BillingSubscriptionPlan,
	BillingTrialUse,
	CatalogPlan,
	CatalogPlanPrice,
} from "@maple/domain/http"
import {
	getAiCardGate,
	getFeatureQuotas,
	getLapsedPlan,
	getNoCardTrial,
	getTrialNotice,
	hasEndedNoCardTrial,
	hasPaidPlan,
	isCheckoutConfirmed,
	getLegacyPlanInfo,
	getPastDueSubscription,
	getProfilesAccess,
	getQuotaStatus,
	hasBringYourOwnCloudAddOn,
	hasLapsedPlan,
	hasSelectedPlan,
	isLegacyPlan,
	isUsableCustomer,
	resolvePlanAccess,
} from "./plan-gating"

type Customer = BillingCustomer
type Subscription = BillingSubscription
type Balance = BillingBalance
type Plan = CatalogPlan

function buildBalance(_featureId: string, partial: Partial<Balance> = {}): Balance {
	return new BillingBalance({
		granted: 50,
		remaining: 50,
		usage: 0,
		unlimited: false,
		overageAllowed: false,
		...partial,
	})
}

function buildCustomer(
	subscriptions: Subscription[],
	overrides: {
		flags?: Customer["flags"]
		balances?: Customer["balances"]
		trialsUsed?: ReadonlyArray<string>
	} = {},
): Customer {
	return new BillingCustomer({
		id: "cus_1",
		subscriptions,
		balances: overrides.balances ?? {},
		flags: overrides.flags ?? {},
		trialsUsed: Arr.map(overrides.trialsUsed ?? [], (planId) => new BillingTrialUse({ planId })),
	})
}

function buildSubscription(partial: Partial<Subscription> = {}): Subscription {
	return new BillingSubscription({
		planId: "starter",
		plan: new BillingSubscriptionPlan({ name: "Starter", archived: false }),
		autoEnable: false,
		addOn: false,
		status: "active",
		pastDue: false,
		trialEndsAt: null,
		currentPeriodStart: null,
		currentPeriodEnd: null,
		quantity: 1,
		...partial,
	})
}

function buildPlan(partial: Partial<Plan> = {}): Plan {
	return new CatalogPlan({
		id: "startup",
		name: "Startup",
		description: null,
		addOn: false,
		autoEnable: false,
		price: new CatalogPlanPrice({ amount: 39, interval: "month" }),
		items: [],
		archived: false,
		...partial,
	})
}

it("hasSelectedPlan", () => {
	// returns false when customer is missing
	expect.soft(hasSelectedPlan(null)).toBe(false)
	expect.soft(hasSelectedPlan(undefined)).toBe(false)

	// returns true for active paid base plans
	const customer = buildCustomer([buildSubscription()])
	expect.soft(hasSelectedPlan(customer)).toBe(true)

	// returns true for trialing plans (active status with trialEndsAt set)
	const trialingCustomer = buildCustomer([
		buildSubscription({
			status: "active",
			trialEndsAt: DateTime.nowUnsafe().epochMilliseconds + 86400000,
		}),
	])
	expect.soft(hasSelectedPlan(trialingCustomer)).toBe(true)

	// returns false for free, add-on, auto-enabled, or scheduled-only subscriptions
	const freeCustomer = buildCustomer([
		buildSubscription({
			planId: "free",
			plan: new BillingSubscriptionPlan({ name: "Free", archived: false }),
		}),
	])
	const addOnCustomer = buildCustomer([buildSubscription({ addOn: true })])
	const defaultCustomer = buildCustomer([buildSubscription({ autoEnable: true })])
	const scheduledCustomer = buildCustomer([buildSubscription({ status: "scheduled" })])

	expect.soft(hasSelectedPlan(freeCustomer)).toBe(false)
	expect.soft(hasSelectedPlan(addOnCustomer)).toBe(false)
	expect.soft(hasSelectedPlan(defaultCustomer)).toBe(false)
	expect.soft(hasSelectedPlan(scheduledCustomer)).toBe(false)
})

it("getLapsedPlan / hasLapsedPlan", () => {
	// returns nothing for an org that never held a plan
	expect.soft(hasLapsedPlan(buildCustomer([]))).toBe(false)
	expect
		.soft(hasLapsedPlan(buildCustomer([buildSubscription({ status: "expired", addOn: true })])))
		.toBe(false)
	expect
		.soft(hasLapsedPlan(buildCustomer([buildSubscription({ status: "expired", autoEnable: true })])))
		.toBe(false)
	expect
		.soft(
			hasLapsedPlan(
				buildCustomer([
					buildSubscription({
						status: "expired",
						planId: "free",
						plan: new BillingSubscriptionPlan({ name: "Free", archived: false }),
					}),
				]),
			),
		)
		.toBe(false)

	{
		// returns the plan for an org whose subscription lapsed
		const expired = buildCustomer([buildSubscription({ status: "expired" })])
		const canceled = buildCustomer([buildSubscription({ status: "canceled" })])

		expect.soft(hasLapsedPlan(expired)).toBe(true)
		expect.soft(hasLapsedPlan(canceled)).toBe(true)
		expect.soft(getLapsedPlan(expired)?.planId).toBe("starter")
	}
	{
		// returns nothing while an active plan exists, even alongside an expired one
		const customer = buildCustomer([
			buildSubscription({ planId: "old", status: "expired" }),
			buildSubscription({ planId: "startup", status: "active" }),
		])
		expect.soft(hasLapsedPlan(customer)).toBe(false)
	}
	{
		// picks the most recently ended subscription
		const customer = buildCustomer([
			buildSubscription({ planId: "old", status: "expired", currentPeriodEnd: 1_000 }),
			buildSubscription({ planId: "recent", status: "expired", currentPeriodEnd: 5_000 }),
		])
		expect.soft(getLapsedPlan(customer)?.planId).toBe("recent")
	}

	// returns nothing when there is no customer at all
	expect.soft(hasLapsedPlan(null)).toBe(false)
	expect.soft(hasLapsedPlan(undefined)).toBe(false)
	expect.soft(getLapsedPlan(null)).toBeNull()
})

describe("resolvePlanAccess", () => {
	// The one gate both /quick-start and __root read. Every case here is a route
	// decision: "onboarding" is the only verdict that shows the new-user wizard,
	// so anything ambiguous must resolve to something else.
	const active = buildCustomer([buildSubscription({ status: "active" })])
	const lapsed = buildCustomer([buildSubscription({ status: "expired" })])
	const neverSubscribed = buildCustomer([])

	it("waits while the customer query is unsettled", () => {
		expect.soft(resolvePlanAccess({ customer: undefined, isLoading: true })).toBe("loading")
		// Loading wins even over a retained previous value: the fresh answer is
		// what the redirect will be applied to.
		expect.soft(resolvePlanAccess({ customer: active, isLoading: true })).toBe("loading")

		// sends a current subscriber to the app
		expect.soft(resolvePlanAccess({ customer: active, isLoading: false })).toBe("app")

		// sends a lapsed subscriber to the app, not back through onboarding
		expect.soft(resolvePlanAccess({ customer: lapsed, isLoading: false })).toBe("app")

		// onboards only an org that has never held a plan
		expect.soft(resolvePlanAccess({ customer: neverSubscribed, isLoading: false })).toBe("onboarding")

		// fails open when the customer read failed
		// An Autumn outage reads as "no plan" through every predicate. Onboarding a
		// paying customer because billing had a bad minute is the worse failure, so
		// an unusable answer is never a verdict.
		expect
			.soft(resolvePlanAccess({ customer: undefined, error: new Error("502"), isLoading: false }))
			.toBe("unknown")
		// SAFETY: this test intentionally passes Autumn's malformed error body through the customer-shaped boundary.
		const autumnErrorBody = { code: "autumn_api_error" } as unknown as Customer
		expect.soft(resolvePlanAccess({ customer: autumnErrorBody, isLoading: false })).toBe("unknown")
		expect.soft(resolvePlanAccess({ customer: undefined, isLoading: false })).toBe("unknown")
	})
})

it("hasBringYourOwnCloudAddOn", () => {
	// returns false when customer is missing
	expect.soft(hasBringYourOwnCloudAddOn(null)).toBe(false)
	expect.soft(hasBringYourOwnCloudAddOn(undefined)).toBe(false)

	{
		// returns true when bringyourowncloud flag is present
		const customer = buildCustomer([], {
			flags: {
				bringyourowncloud: {
					id: "flag_1",
					planId: null,
					expiresAt: null,
					featureId: "bringyourowncloud",
				},
			},
		})

		expect.soft(hasBringYourOwnCloudAddOn(customer)).toBe(true)
	}
	{
		// returns false when bringyourowncloud flag is missing
		const customer = buildCustomer([])

		expect.soft(hasBringYourOwnCloudAddOn(customer)).toBe(false)
	}
})

describe("malformed / error-shaped customer payloads", () => {
	// Autumn's customer read surfaces an upstream response-validation failure as a
	// `200` whose body is `{ code: "autumn_api_error" }` — it has no
	// `subscriptions`/`flags`. The gating helpers must treat it as "no usable
	// customer" rather than throwing `Cannot read properties of undefined
	// (reading 'find')`, which previously took down every route.
	// SAFETY: this test intentionally passes Autumn's malformed error body through the customer-shaped boundary.
	const errorPayload = {
		message: "Response validation failed",
		code: "autumn_api_error",
		statusCode: 200,
	} as unknown as Customer

	it("isUsableCustomer distinguishes real customers from error payloads", () => {
		expect.soft(isUsableCustomer(null)).toBe(false)
		expect.soft(isUsableCustomer(undefined)).toBe(false)
		expect.soft(isUsableCustomer(errorPayload)).toBe(false)
		expect.soft(isUsableCustomer(buildCustomer([]))).toBe(true)

		// gating helpers never throw on an error payload and fail closed
		expect(() => hasSelectedPlan(errorPayload)).not.toThrow()
		expect(hasSelectedPlan(errorPayload)).toBe(false)
		// An Autumn error must never read as "this org used to have a plan" — that
		// would wave a brand-new org past the onboarding gate.
		expect(() => hasLapsedPlan(errorPayload)).not.toThrow()
		expect(hasLapsedPlan(errorPayload)).toBe(false)
		expect(hasBringYourOwnCloudAddOn(errorPayload)).toBe(false)
		// Not a verdict on the plan either: the Profiles tab keeps its neutral copy.
		expect(getProfilesAccess(errorPayload)).toBe("unknown")
		expect(getQuotaStatus(errorPayload)).toBe("ok")
		expect(getFeatureQuotas(errorPayload)).toEqual([])
	})
})

it("getQuotaStatus / getFeatureQuotas", () => {
	{
		// returns ok when under 80% of grant
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 50, usage: 30 }) },
		})
		expect.soft(getQuotaStatus(customer)).toBe("ok")
	}
	{
		// returns approaching between 80% and 100%
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 50, usage: 45 }) },
		})
		expect.soft(getQuotaStatus(customer)).toBe("approaching")
	}
	{
		// returns over at or above 100%
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 50, usage: 55 }) },
		})
		expect.soft(getQuotaStatus(customer)).toBe("over")
	}
	{
		// takes the worst standing across features
		const customer = buildCustomer([buildSubscription()], {
			balances: {
				logs: buildBalance("logs", { granted: 50, usage: 10 }),
				traces: buildBalance("traces", { granted: 50, usage: 60 }),
			},
		})
		expect.soft(getQuotaStatus(customer)).toBe("over")
	}
	{
		// never flags usage-based features (overage allowed)
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 50, usage: 200, overageAllowed: true }) },
		})
		expect.soft(getQuotaStatus(customer)).toBe("ok")
		expect.soft(getFeatureQuotas(customer)).toHaveLength(0)
	}
	{
		// never flags unlimited features
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { unlimited: true, usage: 999 }) },
		})
		expect.soft(getQuotaStatus(customer)).toBe("ok")
	}
	{
		// ignores features with no grant
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 0, usage: 5 }) },
		})
		expect.soft(getFeatureQuotas(customer)).toHaveLength(0)
		expect.soft(getQuotaStatus(customer)).toBe("ok")
	}
})

describe("getProfilesAccess", () => {
	const withProfiles = (partial: Partial<Balance>) =>
		buildCustomer([], { balances: { profiles: buildBalance("profiles", partial) } })

	it("is unknown before billing answers", () => {
		expect.soft(getProfilesAccess(null)).toBe("unknown")
		expect.soft(getProfilesAccess(undefined)).toBe("unknown")

		// is not on the plan when the plan grants other signals and no profiles
		expect
			.soft(getProfilesAccess(buildCustomer([], { balances: { logs: buildBalance("logs") } })))
			.toBe("not_on_plan")

		// is allowed while an allowance has room, bills overage or is unlimited
		expect.soft(getProfilesAccess(withProfiles({ granted: 10, usage: 3, remaining: 7 }))).toBe("allowed")
		expect
			.soft(
				getProfilesAccess(
					withProfiles({ granted: 10, usage: 40, remaining: 0, overageAllowed: true }),
				),
			)
			.toBe("allowed")
		expect.soft(getProfilesAccess(withProfiles({ unlimited: true, remaining: 0 }))).toBe("allowed")

		// is used up once a capped allowance has nothing left, as the trial's is
		expect.soft(getProfilesAccess(withProfiles({ granted: 10, usage: 10, remaining: 0 }))).toBe("used_up")
		// Autumn can leave `remaining` out: the grant less the usage stands in for it.
		expect
			.soft(
				getProfilesAccess(
					buildCustomer([], {
						balances: { profiles: new BillingBalance({ granted: 10, usage: 12 }) },
					}),
				),
			)
			.toBe("used_up")
	})
})

it("getPastDueSubscription", () => {
	// returns null when customer is missing or error-shaped
	expect.soft(getPastDueSubscription(null)).toBeNull()
	expect.soft(getPastDueSubscription(buildCustomer([]))).toBeNull()

	// returns the past-due subscription
	const sub = buildSubscription({ planId: "past_due_plan", pastDue: true })
	expect.soft(getPastDueSubscription(buildCustomer([sub]))?.planId).toBe("past_due_plan")

	// returns null when no subscription is past due
	expect.soft(getPastDueSubscription(buildCustomer([buildSubscription()]))).toBeNull()

	// ignores add-on subscriptions
	const addOn = buildSubscription({ addOn: true, pastDue: true })
	expect.soft(getPastDueSubscription(buildCustomer([addOn]))).toBeNull()
})

describe("isLegacyPlan / getLegacyPlanInfo", () => {
	// Current catalog from listPlans: only "startup" is offered.
	const catalog = [buildPlan({ id: "startup", name: "Startup" })]

	it("flags the legacy free tier regardless of catalog", () => {
		expect.soft(isLegacyPlan(buildSubscription({ planId: "free" }), catalog)).toBe(true)
		expect
			.soft(
				isLegacyPlan(
					buildSubscription({ planId: "old", plan: buildPlan({ name: "Free" }) }),
					catalog,
				),
			)
			.toBe(true)

		// flags a plan that is no longer in the catalog
		expect.soft(isLegacyPlan(buildSubscription({ planId: "starter" }), catalog)).toBe(true)

		// flags a catalog plan marked archived
		const archivedCatalog = [buildPlan({ id: "startup", archived: true })]
		expect.soft(isLegacyPlan(buildSubscription({ planId: "startup" }), archivedCatalog)).toBe(true)

		// does not flag a current, offered plan
		expect.soft(isLegacyPlan(buildSubscription({ planId: "startup" }), catalog)).toBe(false)

		// does not flag while the catalog is still unknown (loading)
		expect.soft(isLegacyPlan(buildSubscription({ planId: "starter" }), null)).toBe(false)
		expect.soft(isLegacyPlan(buildSubscription({ planId: "starter" }), [])).toBe(false)

		// getLegacyPlanInfo reflects the active plan against the catalog
		const legacy = buildCustomer([
			buildSubscription({ planId: "starter", plan: buildPlan({ id: "starter", name: "Starter" }) }),
		])
		expect.soft(getLegacyPlanInfo(legacy, catalog)).toEqual({ isLegacy: true, planName: "Starter" })

		const current = buildCustomer([
			buildSubscription({ planId: "startup", plan: buildPlan({ id: "startup", name: "Startup" }) }),
		])
		expect.soft(getLegacyPlanInfo(current, catalog)).toEqual({ isLegacy: false, planName: "Startup" })

		expect
			.soft(getLegacyPlanInfo(buildCustomer([]), catalog))
			.toEqual({ isLegacy: false, planName: null })

		// falls back to planId for the name when the subscription has no plan object
		// getOrCreateCustomer does not expand subscription.plan in practice.
		const customer = buildCustomer([buildSubscription({ planId: "starter", plan: null })])
		expect.soft(getLegacyPlanInfo(customer, catalog)).toEqual({ isLegacy: true, planName: "starter" })
	})
})

describe("the no-card trial", () => {
	const DAY = 24 * 60 * 60 * 1000
	const NOW = 1_800_000_000_000
	const onTrial = (daysLeft: number, balances: Customer["balances"] = {}) =>
		buildCustomer(
			[buildSubscription({ planId: "trial", plan: null, trialEndsAt: NOW + daysLeft * DAY })],
			{
				balances,
			},
		)
	const used = (usage: number) => buildBalance("logs", { granted: 100, usage, remaining: 100 - usage })

	it("counts its days left and is not a paid plan", () => {
		{
			const customer = onTrial(8.5)
			expect.soft(getNoCardTrial(customer, NOW)).toEqual({ endsAt: NOW + 8.5 * DAY, daysRemaining: 9 })
			expect.soft(hasPaidPlan(customer)).toBe(false)
			expect.soft(hasSelectedPlan(customer)).toBe(true)
		}
		{
			// is absent on a paid plan, which ends a checkout wait
			const customer = buildCustomer([buildSubscription({ planId: "startup", trialEndsAt: NOW + DAY })])
			expect.soft(getNoCardTrial(customer, NOW)).toBeNull()
			expect.soft(hasPaidPlan(customer)).toBe(true)
			expect.soft(getTrialNotice(customer, NOW)).toBeNull()
		}
		{
			// asks for a card for a capped signal first, naming each one at its cap
			const notice = getTrialNotice(
				onTrial(2, { logs: used(100), traces: used(85), metrics: used(100) }),
				NOW,
			)
			expect.soft(notice?._tag).toBe("Capped")
			expect.soft(notice?._tag === "Capped" ? notice.featureIds : []).toEqual(["logs", "metrics"])
		}

		// asks in the last days, before a cap only nears
		expect.soft(getTrialNotice(onTrial(3, { logs: used(85) }), NOW)?._tag).toBe("Ending")
		expect.soft(getTrialNotice(onTrial(10, { logs: used(85) }), NOW)?._tag).toBe("Approaching")
		expect.soft(getTrialNotice(onTrial(10, { logs: used(10) }), NOW)?._tag).toBe("Flowing")
		// a test trace is not data flowing
		expect.soft(getTrialNotice(onTrial(10, { traces: used(0.0001) }), NOW)).toBeNull()

		{
			// counts a bought plan or add-on as paid, never the trial, the free row or an auto-enabled one
			const paid = (sub: Partial<Subscription>) => hasPaidPlan(buildCustomer([buildSubscription(sub)]))
			expect.soft(paid({ planId: "free" })).toBe(false)
			expect.soft(paid({ planId: "starter", autoEnable: true })).toBe(false)
			expect.soft(paid({ planId: "trial" })).toBe(false)
			expect.soft(paid({ planId: "bringyourowncloud", addOn: true })).toBe(true)
			expect.soft(paid({ planId: "startup", status: "expired" })).toBe(false)
		}
		{
			// a checkout for an add-on waits for the add-on, not the plan it is bought on top of
			const startup = buildSubscription({ planId: "startup" })
			const addOn = buildSubscription({ planId: "bringyourowncloud", addOn: true })
			const before = buildCustomer([startup])
			expect.soft(isCheckoutConfirmed(before, "bringyourowncloud")).toBe(false)
			expect.soft(isCheckoutConfirmed(before, null)).toBe(true)
			expect.soft(isCheckoutConfirmed(buildCustomer([startup, addOn]), "bringyourowncloud")).toBe(true)
		}
		{
			// tells an ended trial from an ended subscription
			const endedTrial = buildCustomer([
				buildSubscription({ planId: "trial", status: "expired", trialEndsAt: NOW - DAY }),
			])
			const endedPlan = buildCustomer([buildSubscription({ planId: "startup", status: "expired" })])
			expect.soft(hasEndedNoCardTrial(endedTrial)).toBe(true)
			expect.soft(hasEndedNoCardTrial(endedPlan)).toBe(false)
			expect.soft(resolvePlanAccess({ customer: endedTrial, isLoading: false })).toBe("app")
		}
		{
			// keeps an ended trial in the app once Autumn deletes its row, as it does at the end
			// Autumn's payload for a sandbox customer after its no-card trial ended (2026-11-26).
			const rowGone = buildCustomer([], { trialsUsed: ["trial"] })
			expect.soft(hasLapsedPlan(rowGone)).toBe(true)
			expect.soft(hasEndedNoCardTrial(rowGone)).toBe(true)
			expect.soft(resolvePlanAccess({ customer: rowGone, isLoading: false })).toBe("app")
			// A Startup card trial on record too: the org paid once, so its banner is the plan's.
			expect
				.soft(hasEndedNoCardTrial(buildCustomer([], { trialsUsed: ["trial", "startup"] })))
				.toBe(false)
			// Nothing on record is still a new org.
			expect
				.soft(
					resolvePlanAccess({ customer: buildCustomer([], { trialsUsed: [] }), isLoading: false }),
				)
				.toBe("onboarding")
		}
	})
})

describe("getAiCardGate", () => {
	const trial = buildSubscription({ planId: "trial", trialEndsAt: Date.UTC(2026, 11, 9) })

	it("asks for a card on the no-card trial and for a plan once none is active", () => {
		expect.soft(getAiCardGate(buildCustomer([trial]))).toBe("trial")
		expect
			.soft(getAiCardGate(buildCustomer([buildSubscription({ planId: "trial", status: "expired" })])))
			.toBe("no_plan")
		expect.soft(getAiCardGate(buildCustomer([]))).toBe("no_plan")

		// lets a paid plan through, and asks a trial org for a card even with the OpenRouter add-on
		expect.soft(getAiCardGate(buildCustomer([buildSubscription({ planId: "startup" })]))).toBeNull()
		// The add-on is not a plan; only a configured key (server-side) runs AI without one.
		expect
			.soft(
				getAiCardGate(
					buildCustomer([trial, buildSubscription({ planId: "openrouter_byok", addOn: true })]),
				),
			)
			.toBe("trial")

		// says nothing before billing answers: the server still checks
		expect.soft(getAiCardGate(undefined)).toBeNull()
	})
})
