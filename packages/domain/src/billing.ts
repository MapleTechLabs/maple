import { Array as Arr, Option, Predicate, Record as Rec, Schema, String as Str } from "effect"
import type { BrandId } from "./brand"

/**
 * Shared billing gate — the single source of truth for "is this an actively
 * selected paid plan?", used by both the web redirect gate
 * (apps/web/src/page/kit/billing/plan-gating.ts) and the API customer-cache TTL
 * (packages/backend/src/services/billing/autumn-client.ts) so the two can't drift. Structurally
 * typed so `autumn-js` stays out of `@maple/domain`; Autumn's `Subscription`
 * shape satisfies it.
 */
export interface PlanGatingSubscription {
	readonly status?: string | null
	readonly addOn?: boolean | null
	readonly autoEnable?: boolean | null
	readonly planId?: string | null
	readonly plan?: { readonly name?: string | null } | null
}

/**
 * A real plan subscription — not an add-on, an auto-enabled entitlement, or the
 * legacy free tier — whatever its status. Status-blind on purpose: a lapsed
 * (`expired` / `canceled`) row still identifies a returning customer, which is
 * what tells the web gate to keep them in the app rather than dropping them back
 * into new-user onboarding.
 */
export function isPlanSubscription(sub: PlanGatingSubscription | null | undefined): boolean {
	if (!sub) return false
	if (sub.addOn || sub.autoEnable) return false
	const isFree = (name: string | null | undefined) => name != null && Str.toLowerCase(name) === "free"
	if (isFree(sub.planId) || isFree(sub.plan?.name)) return false
	return true
}

/** Active, and not an add-on / auto-enabled / legacy-free tier. Trials count — Autumn reports them as `active`. */
export function isActivePlanSubscription(sub: PlanGatingSubscription | null | undefined): boolean {
	return isPlanSubscription(sub) && sub?.status === "active"
}

/**
 * The OpenRouter key add-on: the plan an org attaches and the boolean feature it grants. With it,
 * the org's AI turns run on its own OpenRouter key and Maple stops metering their tokens.
 */
export const OPENROUTER_BYOK_ADDON_ID = "openrouter_byok"
export const OPENROUTER_BYOK_FEATURE_ID = "openrouter_byok"

/**
 * Lets an org pay for other orgs (sub-orgs keep their data, their billing rolls up here). Granted
 * by hand on the billing org's plan in Autumn: pooling allowances across orgs is a pricing decision.
 */
export const BILLING_SUB_ORGS_FEATURE_ID = "billing_sub_orgs"

/**
 * Self-serve add-ons on any plan, $100/month each: single sign-on (one SAML/OIDC connection) and
 * SCIM provisioning on top of it. Each add-on plan grants the boolean feature of the same id.
 */
export const ENTERPRISE_SSO_ADDON_ID = "enterprise_sso"
export const ENTERPRISE_SSO_FEATURE_ID = "enterprise_sso"
export const ENTERPRISE_SCIM_ADDON_ID = "enterprise_scim"
export const ENTERPRISE_SCIM_FEATURE_ID = "enterprise_scim"

/**
 * The no-card trial: Startup's allowances as hard caps (no overage price), for 14 days. Adding a card
 * attaches Startup with the days left; never listed in a plan catalog.
 */
export const TRIAL_PLAN_ID = "trial"

/** Days the no-card trial runs. */
export const TRIAL_DURATION_DAYS = 14

/** GB of each byte signal (logs, metrics, traces) the no-card trial includes, a hard cap. */
export const TRIAL_SIGNAL_GB = 100

/** The base plan a card buys; the no-card trial's days carry over to it. */
export const STARTUP_PLAN_ID = "startup"

/**
 * Safesight Team, the security-only plan: flat price, no observability allowances, so the ingest
 * gateway and the uptime allowance find no balance and refuse, as for an org with no plan. Its own
 * Autumn group, so a Maple plan can sit beside it.
 */
export const SAFESIGHT_TEAM_PLAN_ID = "safesight_team"

/** The boolean feature that marks a plan as the security product on its own. */
export const SECURITY_PRODUCT_FEATURE_ID = "security_product"

/** Safesight Team's flat monthly price, in dollars. */
export const SAFESIGHT_TEAM_PRICE_USD = 249

/** Developers Safesight Team covers. Seats are not metered yet: the plan copy states the limit. */
export const SAFESIGHT_TEAM_DEVELOPERS = 25

/** Dollars of AI credit Safesight Team includes each month; usage past it is billed per credit. */
export const SAFESIGHT_TEAM_AI_CREDITS_USD = 50

/** The product a plan is sold under: Safesight Team is Safesight's, every other plan Maple's. */
export const planBrandOf = (planId: string): BrandId =>
	planId === SAFESIGHT_TEAM_PLAN_ID ? "safesight" : "maple"

const DAY_MS = 24 * 60 * 60 * 1000

/** A subscription row as the trial helpers read it. */
export interface TrialSubscription extends PlanGatingSubscription {
	readonly trialEndsAt?: number | null
}

/**
 * Why Maple AI waits on billing: `trial` while the no-card trial runs (a card unlocks it, nothing
 * charged until the trial ends), `no_plan` when no paid plan is active (an ended trial, a lapsed
 * plan, none at all). Gating on the plan, not the balance, keeps a trial that vanished from
 * Autumn from reading as an unmetered plan.
 */
export type AiCardGate = "trial" | "no_plan"

/**
 * The org's `AiCardGate`, or none once a paid plan is active (custom and legacy plans included). A
 * past-due plan is still active (Autumn flags it `pastDue`), so it keeps Maple AI.
 */
export const aiCardGateOf = (
	subscriptions: ReadonlyArray<PlanGatingSubscription>,
): Option.Option<AiCardGate> => {
	if (Arr.some(subscriptions, (sub) => isActivePlanSubscription(sub) && sub.planId !== TRIAL_PLAN_ID))
		return Option.none()
	const isOnTrial = Arr.some(
		subscriptions,
		(sub) => sub.planId === TRIAL_PLAN_ID && sub.status === "active",
	)
	return Option.some(isOnTrial ? "trial" : "no_plan")
}

/** A trial Autumn recorded the org starting (`trials_used`). It outlives the subscription row. */
export interface TrialUse {
	readonly planId: string
}

/** The org held a base plan, the trial included: the no-card trial is once per org. */
export const hasHadPlan = (subscriptions: ReadonlyArray<TrialSubscription>): boolean =>
	Arr.some(subscriptions, isPlanSubscription)

/**
 * The org held a plan or started a trial, whatever its state now. Autumn deletes an ended no-card
 * trial's subscription row (seen 2026-11-26) but keeps it in `trials_used`, so both are read.
 */
export const hasPlanHistory = (
	subscriptions: ReadonlyArray<TrialSubscription>,
	trialsUsed: ReadonlyArray<TrialUse> | null | undefined,
): boolean => hasHadPlan(subscriptions) || Arr.isReadonlyArrayNonEmpty(trialsUsed ?? [])

/** When the org's no-card trial ends (or ended); none if it never had one. */
export const trialEndOf = (subscriptions: ReadonlyArray<TrialSubscription>): Option.Option<number> => {
	const ends = Arr.flatMap(subscriptions, (sub) =>
		sub.planId === TRIAL_PLAN_ID && sub.trialEndsAt != null ? [sub.trialEndsAt] : [],
	)
	return Arr.isReadonlyArrayNonEmpty(ends) ? Option.some(Math.max(...ends)) : Option.none()
}

/**
 * The trial a Startup attach carries: the no-card trial's days left, rounded up, so the card is
 * first charged when that trial would have ended; `null` (bill now) once it ended, its row gone
 * included; `undefined` (the plan's own terms) for an org that never trialed.
 */
export const startupTrialDays = (
	subscriptions: ReadonlyArray<TrialSubscription>,
	trialsUsed: ReadonlyArray<TrialUse> | null | undefined,
	now: number,
): number | null | undefined =>
	Option.match(trialEndOf(subscriptions), {
		onNone: () =>
			Arr.some(trialsUsed ?? [], (trial) => trial.planId === TRIAL_PLAN_ID) ? null : undefined,
		onSome: (end) => (end > now ? Math.ceil((end - now) / DAY_MS) : null),
	})

/** AI usage in dollars: one credit is one dollar. Chat, triage, reviews and security audits draw on it. */
export const AI_CREDITS_FEATURE_ID = "ai_credits"

/** The surface an AI credit charge is tracked under, as Autumn's `properties.source`. */
export const AiCreditSource = Schema.Literals(["chat", "triage", "review", "bot", "security_audit"])
export type AiCreditSource = typeof AiCreditSource.Type

/** Uptime monitors an org has, metered as continuous use: +1 on create, -1 on delete. */
export const UPTIME_MONITORS_FEATURE_ID = "uptime_monitors"

/** Uptime monitors a plan includes; the trial stops here, Startup bills each one past it. */
export const UPTIME_MONITORS_INCLUDED = 10

/** Dollars a month for each uptime monitor past the included ones, on a plan with a card. */
export const UPTIME_MONITOR_OVERAGE_USD = 0.5

/** That price as copy reads it: "$0.50". */
export const UPTIME_MONITOR_OVERAGE_LABEL = `$${UPTIME_MONITOR_OVERAGE_USD.toFixed(2)}`

/** Percent Autumn adds to a model's token price on `ai_credits`; audits apply it to their own cost. */
export const AI_CREDITS_MARKUP_PERCENT = 20

/** What a provider charged, as the AI credits an org pays for it. */
export const aiCreditsUsd = (providerUsd: number): number =>
	providerUsd * (1 + AI_CREDITS_MARKUP_PERCENT / 100)

/**
 * The plan features a pricing card lists, in display order. An allowlist on purpose: a feature
 * added to a plan for metering or gating (raw AI tokens) stays off every card
 * until it is added here.
 */
export const PRICING_CARD_FEATURE_IDS = [
	"logs",
	"traces",
	"metrics",
	"profiles",
	"browser_sessions",
	"product_events",
	"ai_credits",
] as const

const pricingCardFeatureIds: ReadonlySet<string> = new Set(PRICING_CARD_FEATURE_IDS)

export const isPricingCardFeature = (featureId: string | null | undefined): featureId is string =>
	featureId !== null && featureId !== undefined && pricingCardFeatureIds.has(featureId)

/** Billed features not yet advertised: kept off the public pricing page and the onboarding plan cards. */
const UNADVERTISED_FEATURE_IDS: ReadonlySet<string> = new Set(["profiles", "ai_credits"])

/** A pricing card feature the public pricing surfaces list; the billing page lists every card feature. */
export const isAdvertisedPricingFeature = (featureId: string | null | undefined): featureId is string =>
	isPricingCardFeature(featureId) && !UNADVERTISED_FEATURE_IDS.has(featureId)

/** Does a raw Autumn customer carry this boolean feature? Autumn keys granted ones under `flags`. */
export const customerHasFlag = (response: unknown, featureId: string): boolean =>
	Predicate.isObject(response) &&
	Predicate.isObject(response.flags) &&
	Predicate.isObject(response.flags[featureId])

// Cycle pricing
//
// One definition of "what does this cycle cost so far", in cents, used by the
// billing page's spend chart and invoice estimates.
//
// Cents throughout. Rates are per-unit dollars in the Autumn catalog (e.g.
// $0.30/GB, $0.002/session), so the multiply happens in cents and rounds once,
// at the end — not per feature.

export interface FeatureUsagePricing {
	/** Usage this cycle, in the feature's billed unit (GB, or a raw count). */
	readonly used: number
	/** Included allotment in the same unit. `null` when unknown — priced as 0 overage. */
	readonly included: number | null
	/** Overage price per unit, in dollars. `null` when unknown — the estimate is partial. */
	readonly ratePerUnit: number | null
	/** True when the feature is unlimited on this plan: never any overage. */
	readonly unlimited?: boolean
	/**
	 * `false` when the plan hard-caps this feature: usage past the allotment is
	 * rejected, never billed. Distinct from "we don't know the rate" — a hard cap
	 * costs a knowable $0, so it must NOT make the estimate partial. Autumn reports
	 * it per feature on the customer's balances.
	 */
	readonly overageAllowed?: boolean
	/**
	 * The org's overage cap for this feature, in units past the allotment. Usage
	 * beyond it is rejected at the gateway, so it bounds both spend and projection.
	 */
	readonly overageLimit?: number | undefined
}

export interface CycleSpend {
	readonly totalCents: number
	readonly baseCents: number
	readonly overageCents: number
	/** Overage cents per featureId, for the "top cost driver" and the per-feature cards. */
	readonly overageByFeature: Record<string, number>
	/**
	 * True when some component couldn't be priced (a legacy plan absent from the
	 * catalog, or overage with no known rate). The total is then a lower bound.
	 */
	readonly partial: boolean
}

const toCents = (dollars: number) => dollars * 100

/**
 * Units consumed this cycle. The balance's `usage` is the meter Autumn invoices
 * from — it resets with the cycle — so it is the authority whenever the feature
 * has a balance. The event aggregate is only the fallback for a feature the
 * customer has no balance for (metered but not on their plan).
 */
export const meteredUsage = (
	balance: { readonly usage?: number | null | undefined } | undefined,
	aggregate: number | null | undefined,
): number => balance?.usage ?? aggregate ?? 0

/** Units of `feature` beyond its included allotment, up to its overage cap. Never negative. */
export function overageUnits(feature: FeatureUsagePricing): number {
	if (feature.unlimited) return 0
	if (feature.included == null) return 0
	const over = Math.max(0, feature.used - feature.included)
	return feature.overageLimit === undefined ? over : Math.min(over, Math.max(0, feature.overageLimit))
}

/** Can this feature bill past its allotment at all? */
export const billsOverage = (feature: FeatureUsagePricing): boolean =>
	feature.unlimited !== true && feature.overageAllowed !== false

/**
 * Estimated spend for the cycle so far: base subscription price plus per-feature
 * overage. No extrapolation — projection is the caller's job, because only the
 * caller knows how far into the cycle it is.
 */
export function cycleSpend({
	baseDollars,
	features,
}: {
	/** Base subscription price(s) for the cycle, in dollars. `null` = unknown (partial). */
	readonly baseDollars: number | null
	readonly features: Readonly<Record<string, FeatureUsagePricing>>
}): CycleSpend {
	let partial = baseDollars == null
	const baseCents = Math.round(toCents(baseDollars ?? 0))

	const overageByFeature: Record<string, number> = {}
	let overageCentsExact = 0

	for (const [featureId, feature] of Rec.toEntries(features)) {
		const units = overageUnits(feature)
		if (units <= 0) {
			overageByFeature[featureId] = 0
			continue
		}
		if (!billsOverage(feature)) {
			// Hard-capped: the excess was rejected at the gateway, not billed. A
			// knowable zero, so the estimate stays exact.
			overageByFeature[featureId] = 0
			continue
		}
		if (feature.ratePerUnit == null) {
			// Overage exists but we have no rate for it — flag the estimate rather
			// than pricing it at zero and under-reporting the bill.
			partial = true
			overageByFeature[featureId] = 0
			continue
		}
		const cents = units * toCents(feature.ratePerUnit)
		overageByFeature[featureId] = Math.round(cents)
		overageCentsExact += cents
	}

	const overageCents = Math.round(overageCentsExact)
	return {
		totalCents: baseCents + overageCents,
		baseCents,
		overageCents,
		overageByFeature,
		partial,
	}
}

/**
 * Where the cycle lands at the current pace: each feature's remaining usage is
 * extrapolated and added to what is already metered, then priced, so overage
 * only starts once the projection crosses the allotment.
 *
 * The pace comes from `cycleUsage` (units recorded inside this cycle), not from
 * `used`: Autumn doesn't reset a balance when a trial converts, so `used` in the
 * first paid cycle still carries the trial. Pacing that over a few paid days
 * projected many times the real bill. A feature without `cycleUsage` paces on
 * `used`. Returns the current spend when nothing has elapsed.
 */
export function projectCycleSpend({
	baseDollars,
	features,
	cycleUsage,
	elapsedMs,
	totalMs,
}: {
	readonly baseDollars: number | null
	readonly features: Readonly<Record<string, FeatureUsagePricing>>
	readonly cycleUsage?: Readonly<Record<string, number | undefined>>
	readonly elapsedMs: number
	readonly totalMs: number
}): number {
	const remaining = elapsedMs <= 0 || totalMs <= elapsedMs ? 0 : (totalMs - elapsedMs) / elapsedMs
	const projected: Record<string, FeatureUsagePricing> = {}
	for (const [featureId, feature] of Rec.toEntries(features)) {
		const paced = Math.min(cycleUsage?.[featureId] ?? feature.used, feature.used)
		projected[featureId] = { ...feature, used: feature.used + paced * remaining }
	}
	return cycleSpend({ baseDollars, features: projected }).totalCents
}

// Whose prices apply
//
// Two sources describe a plan: the customer's OWN subscription plan (expanded
// via `subscriptions.plan`) and the public catalog (`listPlans`). They agree for
// a self-serve customer and diverge for every custom-priced or grandfathered
// one — where the catalog describes what is *for sale*, not what this customer
// pays. Pricing from the catalog in that case bills them at somebody else's
// rates, so the customer's own plan always wins and the catalog is the fallback
// for the (common) case where nothing was expanded.

/** Structural view of a plan's per-feature line, from either source. */
export interface PlanItemLike {
	readonly featureId?: string | null
	readonly included?: number | null
	readonly unlimited?: boolean | null
	readonly price?: {
		readonly amount?: number | null
		/** Units the rate is quoted per (e.g. 1 GB, 1,000 sessions). */
		readonly billingUnits?: number | null
	} | null
}

/** Structural view of a plan, from either source. */
export interface PlanLike {
	readonly id?: string | null
	readonly name?: string | null
	readonly price?: { readonly amount?: number | null; readonly interval?: string | null } | null
	readonly items?: ReadonlyArray<PlanItemLike> | null
}

export interface SubscriptionLike extends PlanGatingSubscription {
	readonly plan?: PlanLike | null
	readonly quantity?: number | null
}

/**
 * The plan that governs a subscription: its own expanded plan when present (and
 * priced), else the catalog entry with the same id.
 *
 * "And priced" matters: an unexpanded `plan` carries only `{ name }`, which would
 * otherwise shadow the catalog entry that does have prices.
 */
export const resolveSubscriptionPlan = <P extends PlanLike>(
	subscription: SubscriptionLike,
	catalog: ReadonlyArray<P>,
): PlanLike | null => {
	const own = subscription.plan
	if (own && (own.price != null || (own.items != null && own.items.length > 0))) return own
	const planId = subscription.planId
	return (
		(planId ? Option.getOrUndefined(Arr.findFirst(catalog, (plan) => plan.id === planId)) : undefined) ??
		own ??
		null
	)
}

/** Is this plan's pricing knowable — i.e. can we quote a bill from it at all? */
export const isPricedPlan = (plan: PlanLike | null): boolean =>
	plan !== null && (plan.price?.amount != null || (plan.items?.length ?? 0) > 0)
