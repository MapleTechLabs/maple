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

describe("hasSelectedPlan", () => {
	it("returns false when customer is missing", () => {
		expect(hasSelectedPlan(null)).toBe(false)
		expect(hasSelectedPlan(undefined)).toBe(false)
	})

	it("returns true for active paid base plans", () => {
		const customer = buildCustomer([buildSubscription()])
		expect(hasSelectedPlan(customer)).toBe(true)
	})

	it("returns true for trialing plans (active status with trialEndsAt set)", () => {
		const trialingCustomer = buildCustomer([
			buildSubscription({
				status: "active",
				trialEndsAt: DateTime.nowUnsafe().epochMilliseconds + 86400000,
			}),
		])
		expect(hasSelectedPlan(trialingCustomer)).toBe(true)
	})

	it("returns false for free, add-on, auto-enabled, or scheduled-only subscriptions", () => {
		const freeCustomer = buildCustomer([
			buildSubscription({
				planId: "free",
				plan: new BillingSubscriptionPlan({ name: "Free", archived: false }),
			}),
		])
		const addOnCustomer = buildCustomer([buildSubscription({ addOn: true })])
		const defaultCustomer = buildCustomer([buildSubscription({ autoEnable: true })])
		const scheduledCustomer = buildCustomer([buildSubscription({ status: "scheduled" })])

		expect(hasSelectedPlan(freeCustomer)).toBe(false)
		expect(hasSelectedPlan(addOnCustomer)).toBe(false)
		expect(hasSelectedPlan(defaultCustomer)).toBe(false)
		expect(hasSelectedPlan(scheduledCustomer)).toBe(false)
	})
})

describe("getLapsedPlan / hasLapsedPlan", () => {
	it("returns nothing for an org that never held a plan", () => {
		expect(hasLapsedPlan(buildCustomer([]))).toBe(false)
		expect(hasLapsedPlan(buildCustomer([buildSubscription({ status: "expired", addOn: true })]))).toBe(
			false,
		)
		expect(
			hasLapsedPlan(buildCustomer([buildSubscription({ status: "expired", autoEnable: true })])),
		).toBe(false)
		expect(
			hasLapsedPlan(
				buildCustomer([
					buildSubscription({
						status: "expired",
						planId: "free",
						plan: new BillingSubscriptionPlan({ name: "Free", archived: false }),
					}),
				]),
			),
		).toBe(false)
	})

	it("returns the plan for an org whose subscription lapsed", () => {
		const expired = buildCustomer([buildSubscription({ status: "expired" })])
		const canceled = buildCustomer([buildSubscription({ status: "canceled" })])

		expect(hasLapsedPlan(expired)).toBe(true)
		expect(hasLapsedPlan(canceled)).toBe(true)
		expect(getLapsedPlan(expired)?.planId).toBe("starter")
	})

	it("returns nothing while an active plan exists, even alongside an expired one", () => {
		const customer = buildCustomer([
			buildSubscription({ planId: "old", status: "expired" }),
			buildSubscription({ planId: "startup", status: "active" }),
		])
		expect(hasLapsedPlan(customer)).toBe(false)
	})

	it("picks the most recently ended subscription", () => {
		const customer = buildCustomer([
			buildSubscription({ planId: "old", status: "expired", currentPeriodEnd: 1_000 }),
			buildSubscription({ planId: "recent", status: "expired", currentPeriodEnd: 5_000 }),
		])
		expect(getLapsedPlan(customer)?.planId).toBe("recent")
	})

	it("returns nothing when there is no customer at all", () => {
		expect(hasLapsedPlan(null)).toBe(false)
		expect(hasLapsedPlan(undefined)).toBe(false)
		expect(getLapsedPlan(null)).toBeNull()
	})
})

describe("resolvePlanAccess", () => {
	// The one gate both /quick-start and __root read. Every case here is a route
	// decision: "onboarding" is the only verdict that shows the new-user wizard,
	// so anything ambiguous must resolve to something else.
	const active = buildCustomer([buildSubscription({ status: "active" })])
	const lapsed = buildCustomer([buildSubscription({ status: "expired" })])
	const neverSubscribed = buildCustomer([])

	it("waits while the customer query is unsettled", () => {
		expect(resolvePlanAccess({ customer: undefined, isLoading: true })).toBe("loading")
		// Loading wins even over a retained previous value: the fresh answer is
		// what the redirect will be applied to.
		expect(resolvePlanAccess({ customer: active, isLoading: true })).toBe("loading")
	})

	it("sends a current subscriber to the app", () => {
		expect(resolvePlanAccess({ customer: active, isLoading: false })).toBe("app")
	})

	it("sends a lapsed subscriber to the app, not back through onboarding", () => {
		expect(resolvePlanAccess({ customer: lapsed, isLoading: false })).toBe("app")
	})

	it("onboards only an org that has never held a plan", () => {
		expect(resolvePlanAccess({ customer: neverSubscribed, isLoading: false })).toBe("onboarding")
	})

	it("fails open when the customer read failed", () => {
		// An Autumn outage reads as "no plan" through every predicate. Onboarding a
		// paying customer because billing had a bad minute is the worse failure, so
		// an unusable answer is never a verdict.
		expect(resolvePlanAccess({ customer: undefined, error: new Error("502"), isLoading: false })).toBe(
			"unknown",
		)
		// SAFETY: this test intentionally passes Autumn's malformed error body through the customer-shaped boundary.
		const autumnErrorBody = { code: "autumn_api_error" } as unknown as Customer
		expect(resolvePlanAccess({ customer: autumnErrorBody, isLoading: false })).toBe("unknown")
		expect(resolvePlanAccess({ customer: undefined, isLoading: false })).toBe("unknown")
	})
})

describe("hasBringYourOwnCloudAddOn", () => {
	it("returns false when customer is missing", () => {
		expect(hasBringYourOwnCloudAddOn(null)).toBe(false)
		expect(hasBringYourOwnCloudAddOn(undefined)).toBe(false)
	})

	it("returns true when bringyourowncloud flag is present", () => {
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

		expect(hasBringYourOwnCloudAddOn(customer)).toBe(true)
	})

	it("returns false when bringyourowncloud flag is missing", () => {
		const customer = buildCustomer([])

		expect(hasBringYourOwnCloudAddOn(customer)).toBe(false)
	})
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
		expect(isUsableCustomer(null)).toBe(false)
		expect(isUsableCustomer(undefined)).toBe(false)
		expect(isUsableCustomer(errorPayload)).toBe(false)
		expect(isUsableCustomer(buildCustomer([]))).toBe(true)
	})

	it("gating helpers never throw on an error payload and fail closed", () => {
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

describe("getQuotaStatus / getFeatureQuotas", () => {
	it("returns ok when under 80% of grant", () => {
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 50, usage: 30 }) },
		})
		expect(getQuotaStatus(customer)).toBe("ok")
	})

	it("returns approaching between 80% and 100%", () => {
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 50, usage: 45 }) },
		})
		expect(getQuotaStatus(customer)).toBe("approaching")
	})

	it("returns over at or above 100%", () => {
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 50, usage: 55 }) },
		})
		expect(getQuotaStatus(customer)).toBe("over")
	})

	it("takes the worst standing across features", () => {
		const customer = buildCustomer([buildSubscription()], {
			balances: {
				logs: buildBalance("logs", { granted: 50, usage: 10 }),
				traces: buildBalance("traces", { granted: 50, usage: 60 }),
			},
		})
		expect(getQuotaStatus(customer)).toBe("over")
	})

	it("never flags usage-based features (overage allowed)", () => {
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 50, usage: 200, overageAllowed: true }) },
		})
		expect(getQuotaStatus(customer)).toBe("ok")
		expect(getFeatureQuotas(customer)).toHaveLength(0)
	})

	it("never flags unlimited features", () => {
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { unlimited: true, usage: 999 }) },
		})
		expect(getQuotaStatus(customer)).toBe("ok")
	})

	it("ignores features with no grant", () => {
		const customer = buildCustomer([buildSubscription()], {
			balances: { logs: buildBalance("logs", { granted: 0, usage: 5 }) },
		})
		expect(getFeatureQuotas(customer)).toHaveLength(0)
		expect(getQuotaStatus(customer)).toBe("ok")
	})
})

describe("getProfilesAccess", () => {
	const withProfiles = (partial: Partial<Balance>) =>
		buildCustomer([], { balances: { profiles: buildBalance("profiles", partial) } })

	it("is unknown before billing answers", () => {
		expect(getProfilesAccess(null)).toBe("unknown")
		expect(getProfilesAccess(undefined)).toBe("unknown")
	})

	it("is not on the plan when the plan grants other signals and no profiles", () => {
		expect(getProfilesAccess(buildCustomer([], { balances: { logs: buildBalance("logs") } }))).toBe(
			"not_on_plan",
		)
	})

	it("is allowed while an allowance has room, bills overage or is unlimited", () => {
		expect(getProfilesAccess(withProfiles({ granted: 10, usage: 3, remaining: 7 }))).toBe("allowed")
		expect(
			getProfilesAccess(withProfiles({ granted: 10, usage: 40, remaining: 0, overageAllowed: true })),
		).toBe("allowed")
		expect(getProfilesAccess(withProfiles({ unlimited: true, remaining: 0 }))).toBe("allowed")
	})

	it("is used up once a capped allowance has nothing left, as the trial's is", () => {
		expect(getProfilesAccess(withProfiles({ granted: 10, usage: 10, remaining: 0 }))).toBe("used_up")
		// Autumn can leave `remaining` out: the grant less the usage stands in for it.
		expect(
			getProfilesAccess(
				buildCustomer([], {
					balances: { profiles: new BillingBalance({ granted: 10, usage: 12 }) },
				}),
			),
		).toBe("used_up")
	})
})

describe("getPastDueSubscription", () => {
	it("returns null when customer is missing or error-shaped", () => {
		expect(getPastDueSubscription(null)).toBeNull()
		expect(getPastDueSubscription(buildCustomer([]))).toBeNull()
	})

	it("returns the past-due subscription", () => {
		const sub = buildSubscription({ planId: "past_due_plan", pastDue: true })
		expect(getPastDueSubscription(buildCustomer([sub]))?.planId).toBe("past_due_plan")
	})

	it("returns null when no subscription is past due", () => {
		expect(getPastDueSubscription(buildCustomer([buildSubscription()]))).toBeNull()
	})

	it("ignores add-on subscriptions", () => {
		const addOn = buildSubscription({ addOn: true, pastDue: true })
		expect(getPastDueSubscription(buildCustomer([addOn]))).toBeNull()
	})
})

describe("isLegacyPlan / getLegacyPlanInfo", () => {
	// Current catalog from listPlans: only "startup" is offered.
	const catalog = [buildPlan({ id: "startup", name: "Startup" })]

	it("flags the legacy free tier regardless of catalog", () => {
		expect(isLegacyPlan(buildSubscription({ planId: "free" }), catalog)).toBe(true)
		expect(
			isLegacyPlan(buildSubscription({ planId: "old", plan: buildPlan({ name: "Free" }) }), catalog),
		).toBe(true)
	})

	it("flags a plan that is no longer in the catalog", () => {
		expect(isLegacyPlan(buildSubscription({ planId: "starter" }), catalog)).toBe(true)
	})

	it("flags a catalog plan marked archived", () => {
		const archivedCatalog = [buildPlan({ id: "startup", archived: true })]
		expect(isLegacyPlan(buildSubscription({ planId: "startup" }), archivedCatalog)).toBe(true)
	})

	it("does not flag a current, offered plan", () => {
		expect(isLegacyPlan(buildSubscription({ planId: "startup" }), catalog)).toBe(false)
	})

	it("does not flag while the catalog is still unknown (loading)", () => {
		expect(isLegacyPlan(buildSubscription({ planId: "starter" }), null)).toBe(false)
		expect(isLegacyPlan(buildSubscription({ planId: "starter" }), [])).toBe(false)
	})

	it("getLegacyPlanInfo reflects the active plan against the catalog", () => {
		const legacy = buildCustomer([
			buildSubscription({ planId: "starter", plan: buildPlan({ id: "starter", name: "Starter" }) }),
		])
		expect(getLegacyPlanInfo(legacy, catalog)).toEqual({ isLegacy: true, planName: "Starter" })

		const current = buildCustomer([
			buildSubscription({ planId: "startup", plan: buildPlan({ id: "startup", name: "Startup" }) }),
		])
		expect(getLegacyPlanInfo(current, catalog)).toEqual({ isLegacy: false, planName: "Startup" })

		expect(getLegacyPlanInfo(buildCustomer([]), catalog)).toEqual({ isLegacy: false, planName: null })
	})

	it("falls back to planId for the name when the subscription has no plan object", () => {
		// getOrCreateCustomer does not expand subscription.plan in practice.
		const customer = buildCustomer([buildSubscription({ planId: "starter", plan: null })])
		expect(getLegacyPlanInfo(customer, catalog)).toEqual({ isLegacy: true, planName: "starter" })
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
		const customer = onTrial(8.5)
		expect(getNoCardTrial(customer, NOW)).toEqual({ endsAt: NOW + 8.5 * DAY, daysRemaining: 9 })
		expect(hasPaidPlan(customer)).toBe(false)
		expect(hasSelectedPlan(customer)).toBe(true)
	})

	it("is absent on a paid plan, which ends a checkout wait", () => {
		const customer = buildCustomer([buildSubscription({ planId: "startup", trialEndsAt: NOW + DAY })])
		expect(getNoCardTrial(customer, NOW)).toBeNull()
		expect(hasPaidPlan(customer)).toBe(true)
		expect(getTrialNotice(customer, NOW)).toBeNull()
	})

	it("asks for a card for a capped signal first, naming each one at its cap", () => {
		const notice = getTrialNotice(
			onTrial(2, { logs: used(100), traces: used(85), metrics: used(100) }),
			NOW,
		)
		expect(notice?._tag).toBe("Capped")
		expect(notice !== null && notice._tag !== "Ending" ? notice.featureIds : []).toEqual([
			"logs",
			"metrics",
		])
	})

	it("asks in the last days, before a cap only nears", () => {
		expect(getTrialNotice(onTrial(3, { logs: used(85) }), NOW)?._tag).toBe("Ending")
		expect(getTrialNotice(onTrial(10, { logs: used(85) }), NOW)?._tag).toBe("Approaching")
		expect(getTrialNotice(onTrial(10, { logs: used(10) }), NOW)).toBeNull()
	})

	it("counts a bought plan or add-on as paid, never the trial, the free row or an auto-enabled one", () => {
		const paid = (sub: Partial<Subscription>) => hasPaidPlan(buildCustomer([buildSubscription(sub)]))
		expect(paid({ planId: "free" })).toBe(false)
		expect(paid({ planId: "starter", autoEnable: true })).toBe(false)
		expect(paid({ planId: "trial" })).toBe(false)
		expect(paid({ planId: "bringyourowncloud", addOn: true })).toBe(true)
		expect(paid({ planId: "startup", status: "expired" })).toBe(false)
	})

	it("tells an ended trial from an ended subscription", () => {
		const endedTrial = buildCustomer([
			buildSubscription({ planId: "trial", status: "expired", trialEndsAt: NOW - DAY }),
		])
		const endedPlan = buildCustomer([buildSubscription({ planId: "startup", status: "expired" })])
		expect(hasEndedNoCardTrial(endedTrial)).toBe(true)
		expect(hasEndedNoCardTrial(endedPlan)).toBe(false)
		expect(resolvePlanAccess({ customer: endedTrial, isLoading: false })).toBe("app")
	})

	it("keeps an ended trial in the app once Autumn deletes its row, as it does at the end", () => {
		// Autumn's payload for a sandbox customer after its no-card trial ended (2026-11-26).
		const rowGone = buildCustomer([], { trialsUsed: ["trial"] })
		expect(hasLapsedPlan(rowGone)).toBe(true)
		expect(hasEndedNoCardTrial(rowGone)).toBe(true)
		expect(resolvePlanAccess({ customer: rowGone, isLoading: false })).toBe("app")
		// A Startup card trial on record too: the org paid once, so its banner is the plan's.
		expect(hasEndedNoCardTrial(buildCustomer([], { trialsUsed: ["trial", "startup"] }))).toBe(false)
		// Nothing on record is still a new org.
		expect(resolvePlanAccess({ customer: buildCustomer([], { trialsUsed: [] }), isLoading: false })).toBe(
			"onboarding",
		)
	})
})

describe("getAiCardGate", () => {
	const trial = buildSubscription({ planId: "trial", trialEndsAt: Date.UTC(2026, 11, 9) })

	it("asks for a card on the no-card trial and for a plan once none is active", () => {
		expect(getAiCardGate(buildCustomer([trial]))).toBe("trial")
		expect(
			getAiCardGate(buildCustomer([buildSubscription({ planId: "trial", status: "expired" })])),
		).toBe("no_plan")
		expect(getAiCardGate(buildCustomer([]))).toBe("no_plan")
	})

	it("lets a paid plan through, and asks a trial org for a card even with the OpenRouter add-on", () => {
		expect(getAiCardGate(buildCustomer([buildSubscription({ planId: "startup" })]))).toBeNull()
		// The add-on is not a plan; only a configured key (server-side) runs AI without one.
		expect(
			getAiCardGate(
				buildCustomer([trial, buildSubscription({ planId: "openrouter_byok", addOn: true })]),
			),
		).toBe("trial")
	})

	it("says nothing before billing answers: the server still checks", () => {
		expect(getAiCardGate(undefined)).toBeNull()
	})
})
