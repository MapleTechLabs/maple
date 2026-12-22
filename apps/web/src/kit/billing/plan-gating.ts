import {
	type AiCardGate,
	aiCardGateOf,
	hasPlanHistory,
	isActivePlanSubscription,
	isPlanSubscription,
	TRIAL_PLAN_ID,
} from "@maple/domain/billing"
import type { BillingBalance, BillingCustomer, BillingSubscription, CatalogPlan } from "@maple/domain/http"
import { DateTime, Number as Num, Array as Arr, Option, String as Str } from "effect"

type Customer = BillingCustomer

type Subscription = BillingSubscription

type Balance = BillingBalance

// Metered ingestion features whose usage we surface alerts for. Mirrors the
// Autumn feature ids defined in apps/api/autumn.config.ts.
const METERED_INGEST_FEATURES = ["logs", "traces", "metrics"] as const

// Surface a warning once usage crosses 80% of the included grant; "over" once it
// reaches 100%.
const APPROACHING_RATIO = 0.8

export type QuotaLevel = "ok" | "approaching" | "over"

export interface FeatureQuota {
	featureId: string
	usage: number
	granted: number
	ratio: number
	level: QuotaLevel
}

function isLegacyFreePlan(sub: Subscription): boolean {
	if (Str.toLowerCase(sub.planId) === "free") return true
	const name = sub.plan?.name
	return typeof name === "string" && Str.toLowerCase(name) === "free"
}

// A subscription is "legacy" when its plan is no longer offered to new customers:
// it's the old free tier, or its planId isn't in the current `listPlans` catalog,
// or it maps to a catalog plan flagged archived. We only fall back to the
// catalog-membership check once the catalog has loaded — an empty/missing catalog
// means "unknown", not "legacy", so the badge never flickers on during load.
export function isLegacyPlan(
	sub: Subscription,
	plans: ReadonlyArray<CatalogPlan> | null | undefined,
): boolean {
	if (isLegacyFreePlan(sub)) return true
	if (sub.planId === TRIAL_PLAN_ID) return false
	if (sub.plan?.archived === true) return true
	if (!plans || plans.length === 0) return false
	return Option.match(
		Arr.findFirst(plans, (plan) => plan.id === sub.planId),
		{ onNone: () => true, onSome: (catalogPlan) => catalogPlan.archived === true },
	)
}

// Autumn's customer read surfaces upstream API failures (e.g. a `200` whose
// body is an `autumn_api_error` from a failed response validation) as `data`
// rather than `error`. Those payloads have no `subscriptions`/`balances`, so a
// blind `customer.subscriptions.find(...)` would throw and take down every
// route. Treat anything without a `subscriptions` array as "no usable customer"
// and let callers fail open instead of crashing.
export function isUsableCustomer(customer: Customer | null | undefined): customer is Customer {
	return !!customer && Arr.isArray(customer.subscriptions)
}

export function getActivePlan(customer: Customer | null | undefined): Subscription | null {
	if (!isUsableCustomer(customer)) return null
	return Option.getOrNull(Arr.findFirst(customer.subscriptions, (sub) => isActivePlanSubscription(sub)))
}

export function hasSelectedPlan(customer: Customer | null | undefined): boolean {
	return getActivePlan(customer) !== null
}

/** Holds something bought with a card: an active subscription (an add-on counts) but the trial. */
export function hasPaidPlan(customer: Customer | null | undefined): boolean {
	return (
		isUsableCustomer(customer) &&
		Arr.some(
			customer.subscriptions,
			(sub) =>
				sub.status === "active" &&
				sub.planId !== TRIAL_PLAN_ID &&
				(sub.addOn === true || isPlanSubscription(sub)),
		)
	)
}

/** The customer carries what checkout sold: `planId`, or any paid plan when the return names none. */
export function isCheckoutConfirmed(customer: Customer | null | undefined, planId: string | null): boolean {
	if (planId === null) return hasPaidPlan(customer)
	return (
		isUsableCustomer(customer) &&
		Arr.some(customer.subscriptions, (sub) => sub.status === "active" && sub.planId === planId)
	)
}

/**
 * The lapsed subscription row, when Autumn kept one: the plan's name for the "ended" banner.
 * When several lapsed, the one that ended last wins. Null for an ended no-card trial, whose row
 * Autumn deletes; `hasLapsedPlan` is the gate, not this.
 */
export function getLapsedPlan(customer: Customer | null | undefined): Subscription | null {
	if (!isUsableCustomer(customer)) return null
	if (getActivePlan(customer) !== null) return null

	let lapsed: Subscription | null = null
	for (const sub of customer.subscriptions) {
		if (!isPlanSubscription(sub)) continue
		if (lapsed === null) {
			lapsed = sub
			continue
		}
		// `currentPeriodEnd` is optional upstream; a row that carries one is
		// always a better answer than one that doesn't.
		if ((sub.currentPeriodEnd ?? -1) > (lapsed.currentPeriodEnd ?? -1)) lapsed = sub
	}
	return lapsed
}

/**
 * Held a plan or started a trial, and holds no plan now. This separates a returning customer from
 * a brand-new org: without it the `__root` gate bounces a lapsed one into new-user onboarding.
 * `trialsUsed` counts because Autumn deletes an ended no-card trial's row.
 */
export function hasLapsedPlan(customer: Customer | null | undefined): boolean {
	return (
		isUsableCustomer(customer) &&
		getActivePlan(customer) === null &&
		hasPlanHistory(customer.subscriptions, customer.trialsUsed)
	)
}

/**
 * What the plan gate may conclude from one customer-query outcome. The `__root`
 * redirect and the `/quick-start` bail-out both derive their behaviour from this
 * so they cannot disagree — the original lapsed-subscriber bug was exactly that
 * disagreement: `__root` failed open on a broken customer read while
 * `/quick-start` read the same failure as "brand new org, show the wizard".
 *
 * - `loading`  — nothing known yet; show a splash (or the optimistic shell).
 * - `unknown`  — the read failed or came back unusable. Fail OPEN: an outage
 *                must never push an existing customer into new-user onboarding.
 * - `app`      — holds a plan, or held one and let it lapse. The app (plus the
 *                reactivation banner) is where both belong.
 * - `onboarding` — genuinely never subscribed. The only state that onboards.
 */
export type PlanAccess = "loading" | "unknown" | "app" | "onboarding"

export function resolvePlanAccess({
	customer,
	error,
	isLoading,
}: {
	customer: Customer | null | undefined
	error?: unknown
	isLoading: boolean
}): PlanAccess {
	if (isLoading) return "loading"
	// A settled query with neither a customer nor an error is a state we have no
	// reading for — treated as an outage rather than as "no plan", for the same
	// reason as above.
	if (error || !isUsableCustomer(customer)) return "unknown"
	if (hasSelectedPlan(customer) || hasLapsedPlan(customer)) return "app"
	return "onboarding"
}

export interface TrialStatus {
	isTrialing: boolean
	daysRemaining: number | null
	trialEndsAt: Date | null
	planName: string | null
	planId: string | null
	planStatus: string | null
}

// Trial standing for the org's active plan, derived purely from the customer.
// `isTrialing` when the active sub carries a future `trialEndsAt`. Drives the
// billing subscription strip and the pricing cards' trial badges.
export function getTrialStatus(customer: Customer | null | undefined): TrialStatus {
	const sub = getActivePlan(customer)
	if (!sub) {
		return {
			isTrialing: false,
			daysRemaining: null,
			trialEndsAt: null,
			planName: null,
			planId: null,
			planStatus: null,
		}
	}

	const isTrialing = sub.trialEndsAt != null && sub.trialEndsAt > DateTime.nowUnsafe().epochMilliseconds
	let daysRemaining: number | null = null
	let trialEndsAt: Date | null = null

	if (isTrialing && sub.trialEndsAt != null) {
		trialEndsAt = DateTime.toDateUtc(DateTime.makeUnsafe(sub.trialEndsAt))
		const msRemaining = Num.subtract(trialEndsAt.getTime(), DateTime.nowUnsafe().epochMilliseconds)
		daysRemaining =
			msRemaining > 0
				? Math.ceil(
						Num.divideUnsafe(
							msRemaining,
							Num.multiply(Num.multiply(Num.multiply(1000, 60), 60), 24),
						),
					)
				: 0
	}

	return {
		isTrialing,
		daysRemaining,
		trialEndsAt,
		planName: sub.plan?.name ?? sub.planId,
		planId: sub.planId,
		planStatus: sub.status,
	}
}

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** Days the trial has left, ending the day it ends on: 1 on its last day, 0 once over. */
const daysLeft = (endsAt: number, nowMs: number): number =>
	endsAt > nowMs ? Math.ceil(Num.divideUnsafe(Num.subtract(endsAt, nowMs), DAY_MS)) : 0

export interface NoCardTrial {
	endsAt: number
	daysRemaining: number
}

/** The org's running no-card trial: its active plan is the trial plan (no card, hard caps). */
export function getNoCardTrial(customer: Customer | null | undefined, nowMs: number): NoCardTrial | null {
	const sub = getActivePlan(customer)
	if (sub === null || sub.planId !== TRIAL_PLAN_ID || sub.trialEndsAt == null) return null
	return { endsAt: sub.trialEndsAt, daysRemaining: daysLeft(sub.trialEndsAt, nowMs) }
}

/**
 * The no-card trial ended without a card: the plan the org lapsed from is the trial. With no
 * lapsed row left, it is when the trial is the only one Autumn recorded.
 */
export function hasEndedNoCardTrial(customer: Customer | null | undefined): boolean {
	if (!isUsableCustomer(customer) || !hasLapsedPlan(customer)) return false
	const lapsed = getLapsedPlan(customer)
	if (lapsed !== null) return lapsed.planId === TRIAL_PLAN_ID
	const trialsUsed = customer.trialsUsed ?? []
	return (
		Arr.isReadonlyArrayNonEmpty(trialsUsed) &&
		Arr.every(trialsUsed, (trial) => trial.planId === TRIAL_PLAN_ID)
	)
}

/**
 * Why Maple AI waits on billing, as the AI credit check refuses it: a card while the no-card trial
 * runs, a plan once none is active. Null before billing answers (the server still checks). The
 * server's own-key exemption needs a configured key, which the customer does not show, so the
 * add-on alone exempts nothing here either.
 */
export function getAiCardGate(customer: Customer | null | undefined): AiCardGate | null {
	return customer == null ? null : Option.getOrNull(aiCardGateOf(customer.subscriptions))
}

/** The Autumn feature the ingest gateway checks before it takes a profile upload. */
const PROFILES_FEATURE = "profiles"

export const PROFILES_ACCESS = ["unknown", "allowed", "not_on_plan", "used_up"] as const
/**
 * Whether ingest takes this org's profiles: its plan has them, lacks them, or has spent a capped
 * allowance. `unknown` before billing answers and where there is no billing (self-hosted).
 */
export type ProfilesAccess = (typeof PROFILES_ACCESS)[number]

/**
 * What the ingest gateway's entitlement check answers for profiles, read off the customer's
 * balances. The tab must not blame, or vouch for, a plan it cannot see.
 */
export function getProfilesAccess(customer: Customer | null | undefined): ProfilesAccess {
	const balances = isUsableCustomer(customer) ? customer.balances : undefined
	if (balances === undefined) return "unknown"
	const balance = balances[PROFILES_FEATURE]
	if (balance === undefined) return "not_on_plan"
	if (balance.unlimited === true || balance.overageAllowed === true) return "allowed"
	const remaining = balance.remaining ?? Num.subtract(balance.granted ?? 0, balance.usage ?? 0)
	return remaining > 0 ? "allowed" : "used_up"
}

/** The trial's last days, when the banner asks for a card. */
const TRIAL_ENDING_DAYS = 3

/** GB of one signal that say an app is sending; onboarding's test trace stays far below it. */
const TRIAL_FLOWING_GB = 0.01

/**
 * What the trial banner says, most urgent first: a signal at its cap (its ingest is refused), the
 * trial's last days, a signal past 80% of its cap, then data simply arriving, which is when a card is
 * worth asking for. `null` before that.
 */
export type TrialNotice =
	| Readonly<{ _tag: "Capped"; featureIds: ReadonlyArray<string>; trial: NoCardTrial }>
	| Readonly<{ _tag: "Ending"; trial: NoCardTrial }>
	| Readonly<{ _tag: "Approaching"; featureIds: ReadonlyArray<string>; trial: NoCardTrial }>
	| Readonly<{ _tag: "Flowing"; trial: NoCardTrial }>

export function getTrialNotice(customer: Customer | null | undefined, nowMs: number): TrialNotice | null {
	const trial = getNoCardTrial(customer, nowMs)
	if (trial === null) return null
	const quotas = getFeatureQuotas(customer)
	const atLevel = (level: QuotaLevel) =>
		Arr.map(
			Arr.filter(quotas, (quota) => quota.level === level),
			(quota) => quota.featureId,
		)
	const capped = atLevel("over")
	if (capped.length > 0) return { _tag: "Capped", featureIds: capped, trial }
	if (trial.daysRemaining <= TRIAL_ENDING_DAYS) return { _tag: "Ending", trial }
	const approaching = atLevel("approaching")
	if (approaching.length > 0) return { _tag: "Approaching", featureIds: approaching, trial }
	return Arr.some(quotas, (quota) => quota.usage >= TRIAL_FLOWING_GB) ? { _tag: "Flowing", trial } : null
}

export function hasBringYourOwnCloudAddOn(customer: Customer | null | undefined): boolean {
	if (!customer) return false

	return !!customer.flags?.bringyourowncloud
}

// A balance is "hard-capped" when it has a finite grant and bills no overage —
// i.e. a base-plan feature with a fixed included amount. Unlimited or
// overage-allowed (usage-based) features are never hard-capped.
function isHardCapped(balance: Balance | undefined): balance is Balance {
	if (!balance) return false
	if (balance.unlimited || balance.overageAllowed) return false
	return (balance.granted ?? 0) > 0
}

// Per-feature quota standing for the hard-capped (base-plan) ingest features.
// Features that are unlimited, usage-based, or un-granted are omitted.
export function getFeatureQuotas(customer: Customer | null | undefined): FeatureQuota[] {
	const balances = customer?.balances
	if (!balances) return []

	const quotas: FeatureQuota[] = []
	for (const featureId of METERED_INGEST_FEATURES) {
		const balance = balances[featureId]
		if (!isHardCapped(balance)) continue

		const granted = balance.granted ?? 0
		const usage = balance.usage ?? 0
		const ratio = granted > 0 ? Num.divideUnsafe(usage, granted) : 0
		const level: QuotaLevel = ratio >= 1 ? "over" : ratio >= APPROACHING_RATIO ? "approaching" : "ok"
		quotas.push({ featureId, usage, granted, ratio, level })
	}
	return quotas
}

// Worst-case quota standing across a base-plan org's hard-capped ingest
// features. "over" means at/over the included limit; "approaching" means within
// 80–100%. Purely informational (drives the in-app usage alert) — nothing is
// blocked. Usage-based and unlimited orgs always resolve to "ok".
export function getQuotaStatus(customer: Customer | null | undefined): QuotaLevel {
	const quotas = getFeatureQuotas(customer)
	if (Arr.some(quotas, (quota) => quota.level === "over")) return "over"
	if (Arr.some(quotas, (quota) => quota.level === "approaching")) return "approaching"
	return "ok"
}

// The first non-add-on subscription with overdue payments, or null. Not gated on
// `status === "active"` — a past-due sub may carry any status, and we always want
// to surface it.
export function getPastDueSubscription(customer: Customer | null | undefined): Subscription | null {
	if (!isUsableCustomer(customer)) return null
	return Option.getOrNull(
		Arr.findFirst(customer.subscriptions, (sub) => !sub.addOn && sub.pastDue === true),
	)
}

// Whether the org's active plan is a legacy/grandfathered one, plus its display
// name (for the billing badge). Mirrors the plan shown in the subscription strip.
export function getLegacyPlanInfo(
	customer: Customer | null | undefined,
	plans: ReadonlyArray<CatalogPlan> | null | undefined,
): {
	isLegacy: boolean
	planName: string | null
} {
	const sub = getActivePlan(customer)
	if (!sub) return { isLegacy: false, planName: null }
	return { isLegacy: isLegacyPlan(sub, plans), planName: sub.plan?.name ?? sub.planId }
}
