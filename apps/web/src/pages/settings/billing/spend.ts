import type {
	AiCreditUsageResponse,
	BillingCustomer,
	BillingUsage,
	CatalogPlan,
	DailySpendResponse,
} from "@maple/domain/http"
import {
	cycleSpend,
	isActivePlanSubscription,
	isPricedPlan,
	meteredUsage,
	projectCycleSpend,
	resolveSubscriptionPlan,
	TRIAL_PLAN_ID,
	UPTIME_MONITORS_FEATURE_ID,
	type FeatureUsagePricing,
	type PlanLike,
} from "@maple/domain/billing"
import { spendLimitFor } from "./controls"
import { sentenceCasePlanName } from "../../../kit/billing/plans"
import { monitorAllowanceOf } from "../../../kit/billing/uptime-allowance"
import { formatQuoteUnits, quoteUnits } from "../../../kit/billing/usage"
import { isStorageFeatureId as isStorageFeature } from "@maple/domain/storage-pricing"
import { pluralize } from "@maple/ui/lib/format"
import { parseWarehouseDateTime } from "@maple/query-client/datetime"
import { Number as Num, DateTime, Array as Arr, Option, Record as Rec, String as Str } from "effect"

/**
 * The billing page's spend model: one place that turns the Autumn snapshot plus
 * the warehouse's daily volume into every number the page renders — the KPI row,
 * the per-feature cards, and the cumulative chart.
 *
 * The dollars come from `@maple/domain/billing`, the shared pricing module.
 * Anything derived here is presentation: which day is
 * "today", how to stack the bands, what the projection line ends at.
 */

/** Features Maple meters, in the order they stack in the chart and read across the cards. */
export const SPEND_FEATURES = [
	"logs",
	"traces",
	"metrics",
	"profiles",
	"storage_traces",
	"storage_logs",
	"storage_metrics",
	"storage_profiles",
	"browser_sessions",
	"product_events",
	"ai_credits",
] as const
export type SpendFeatureId = (typeof SPEND_FEATURES)[number]

export const FEATURE_LABELS: Record<SpendFeatureId, string> = {
	logs: "Logs",
	traces: "Traces",
	metrics: "Metrics",
	profiles: "Profiles",
	storage_traces: "Trace storage",
	storage_logs: "Log storage",
	storage_metrics: "Metric storage",
	storage_profiles: "Profile storage",
	browser_sessions: "Browser sessions",
	product_events: "Product events",
	ai_credits: "AI credits",
} satisfies Record<SpendFeatureId, string>

/**
 * Series colors, validated for contrast on the card surface and for deutan CVD
 * separation. Amber is deliberately absent: it belongs to the limit line, the
 * projection, and the brand — a data band in amber would read as one of those.
 *
 * `product_events` takes the teal slot of the shared chart palette: it sits between
 * the blue of logs and the green of traces without touching either.
 */
export const FEATURE_COLORS: Record<SpendFeatureId, string> = {
	logs: "var(--billing-logs)",
	traces: "var(--billing-traces)",
	metrics: "var(--billing-metrics)",
	// Rust: a flame-graph hue darker than amber and the lime of AI credits, so deutan CVD keeps them apart.
	profiles: "var(--billing-profiles)",
	// Storage is one slate for every signal: it stacks as one band, apart from the ingest hues.
	storage_traces: "var(--billing-storage)",
	storage_logs: "var(--billing-storage)",
	storage_metrics: "var(--billing-storage)",
	storage_profiles: "var(--billing-storage)",
	browser_sessions: "var(--billing-browser-sessions)",
	product_events: "var(--chart-4)",
	// Lime: lighter than the traces green, so the two stay apart under deutan CVD.
	ai_credits: "var(--billing-ai-credits)",
} satisfies Record<SpendFeatureId, string>

/** Singular unit for the count-metered features; every other feature is per GB. */
const COUNT_UNITS = {
	browser_sessions: "session",
	product_events: "event",
	// One credit is one dollar: amounts read as currency, the rate as "$1/credit".
	ai_credits: "credit",
} as const satisfies Partial<Record<SpendFeatureId, string>>

type CountFeatureId = keyof typeof COUNT_UNITS
const isCountFeature = (featureId: string): featureId is CountFeatureId => featureId in COUNT_UNITS
const countUnitOf = (featureId: string) => (isCountFeature(featureId) ? COUNT_UNITS[featureId] : undefined)

/**
 * `browser_sessions` is metered per session, `product_events` per event, `ai_credits` per credit,
 * storage per GB-month; the rest per GB.
 */
export const featureUnit = (featureId: string): "GB" | "GB-month" | "sessions" | "events" | "credits" => {
	if (isStorageFeature(featureId)) return "GB-month"
	const unit = countUnitOf(featureId)
	return unit === undefined ? "GB" : `${unit}s`
}

/**
 * The overage rate as the catalog quotes it: per GB for the byte signals, per
 * unit for sessions, and per million for events ("$5/1M events"):
 * the per-event rate is a fraction of a cent and would read as "$0" if rendered
 * through the currency formatter.
 */
export const formatRateLabel = (feature: FeatureSpend): string | null => {
	if (feature.ratePerUnit === null) return null
	if (isStorageFeature(feature.featureId)) return `$${feature.ratePerUnit.toFixed(2)}/GB-month`
	const unit = countUnitOf(feature.featureId)
	if (unit === undefined) return `$${feature.ratePerUnit.toFixed(2)}/GB`
	const block = quoteUnits(feature.featureId, feature.billingUnits)
	if (block > 1) {
		const perBlock = Num.multiply(feature.ratePerUnit, block)
		return `$${Number(perBlock.toPrecision(6))}/${formatQuoteUnits(block)} ${unit}s`
	}
	return `$${feature.ratePerUnit}/${unit}`
}

/** The rate cell's caption: the quoted rate, or in words why there is none. */
export const rateCaption = (feature: FeatureSpend): string => {
	if (feature.unlimited) return "Included"
	if (feature.overageAllowed === false) return "No overage"
	const rate = formatRateLabel(feature)
	if (rate !== null) return rate
	return feature.included === null ? "Not on plan" : "Rate unavailable"
}

/**
 * The usage meter's two segments, in percent of the bar. An unlimited feature has no
 * allotment to fill, so its bar stays empty instead of reading as maxed out.
 */
export const usageMeter = (
	feature: FeatureSpend,
): { readonly included: number; readonly overage: number } => {
	if (feature.unlimited) return { included: 0, overage: 0 }
	const hardCapped = feature.overageAllowed === false
	if (feature.overageUnits > 0 && !hardCapped) {
		const included =
			feature.included === null || feature.used <= 0
				? 100
				: Num.ReducerMin.combine(
						100,
						Num.multiply(Num.divideUnsafe(feature.included, feature.used), 100),
					)
		return { included, overage: Num.subtract(100, included) }
	}
	const fill =
		feature.included !== null && feature.included > 0
			? Num.ReducerMin.combine(100, Num.multiply(Num.divideUnsafe(feature.used, feature.included), 100))
			: 100
	return { included: fill, overage: 0 }
}

export interface FeatureSpend extends FeatureUsagePricing {
	readonly featureId: SpendFeatureId
	readonly label: string
	/**
	 * Units the catalog quotes the rate per (1 for GB and sessions, 1,000 for
	 * events). `ratePerUnit` is already normalized to ONE unit; this is kept only
	 * so the rate can be shown the way the price list states it.
	 */
	readonly billingUnits: number
	readonly overageUnits: number
	readonly overageCents: number
}

export interface SpendModel {
	readonly currency: string
	readonly baseCents: number
	readonly overageCents: number
	readonly spendCents: number
	readonly projectedCents: number
	readonly partial: boolean
	readonly features: ReadonlyArray<FeatureSpend>
	/** Highest-overage feature, or null when nothing is in overage yet. */
	readonly topDriver: FeatureSpend | null
	readonly cycle: { readonly startMs: number; readonly endMs: number; readonly nowMs: number }
	/** 1-based day of the cycle, and the cycle's length in days. */
	readonly dayOfCycle: number
	readonly cycleDays: number
	/** Name of the active plan, for the plan strip and the offer plate. */
	readonly planName: string | null
	/**
	 * The plan actually governing this cycle — the customer's own expanded plan
	 * when they have one, else the catalog entry. For a custom-priced customer
	 * this is NOT a catalog plan.
	 */
	readonly basePlan: PlanLike | null
	readonly addOns: ReadonlyArray<PlanLike>
	/**
	 * True when the governing plan isn't the public catalog entry it claims to be —
	 * a custom or grandfathered plan. The plans section must not advertise a
	 * catalog plan as theirs in that case.
	 */
	readonly isCustomPlan: boolean
	/** Epoch ms the plan ends on when its cancellation is scheduled; null while it renews. */
	readonly endsAtMs: number | null
	/** The fixed fees behind `baseCents`: the plan, each active add-on, then monitors past the included ones. */
	readonly charges: ReadonlyArray<BaseCharge>
}

export interface BaseCharge {
	readonly key: string
	/** `monitors`: a standing monthly count, so it is fixed like a fee and never paced by the day. */
	readonly kind: "plan" | "addOn" | "monitors"
	readonly name: string
	/** Price times quantity, in dollars; null when the charge cannot be priced. */
	readonly dollars: number | null
	readonly interval: string | null
}

const DAY_MS = 86_400_000

const chargeOf = (
	kind: BaseCharge["kind"],
	sub: BillingCustomer["subscriptions"][number],
	plan: PlanLike | null,
): BaseCharge => {
	const amount = plan?.price?.amount
	const quantity = sub.quantity != null && sub.quantity > 1 ? sub.quantity : 1
	// An add-on priced by usage alone owes no fixed fee; null stays "unknown".
	const fixed = amount ?? (kind === "addOn" && isPricedPlan(plan) ? 0 : null)
	return {
		key: `${kind}:${plan?.id ?? sub.planId}`,
		kind,
		name: plan?.name ?? sub.plan?.name ?? sub.planId,
		dollars: fixed === null ? null : Num.multiply(fixed, quantity),
		interval: plan?.price?.interval ?? null,
	}
}

/** Uptime monitors past the included ones; none while nothing is billed for them. */
const monitorCharge = (customer: BillingCustomer, plan: PlanLike | null): ReadonlyArray<BaseCharge> => {
	const allowance = monitorAllowanceOf(customer)
	if (allowance === null || !allowance.isBilledPastIncluded || allowance.used <= allowance.included)
		return []
	const extra = Num.subtract(allowance.used, allowance.included)
	const price = Option.getOrUndefined(
		Arr.findFirst(plan?.items ?? [], (item) => item.featureId === UPTIME_MONITORS_FEATURE_ID),
	)?.price
	return [
		{
			key: UPTIME_MONITORS_FEATURE_ID,
			kind: "monitors",
			name: `${extra} uptime ${pluralize(extra, "monitor")} past ${allowance.included} included`,
			dollars:
				price?.amount == null
					? null
					: Num.multiply(
							extra,
							Num.divideUnsafe(
								price.amount,
								Num.ReducerMax.combine(price.billingUnits ?? 1, 1),
							),
						),
			interval: "month",
		},
	]
}

const cycleWindow = (customer: BillingCustomer | undefined, nowMs: number) => {
	const active = Arr.findFirst(customer?.subscriptions ?? [], (sub) => sub.status === "active")
	if (
		Option.isSome(active) &&
		active.value.currentPeriodStart != null &&
		active.value.currentPeriodEnd != null
	) {
		return { startMs: active.value.currentPeriodStart, endMs: active.value.currentPeriodEnd }
	}
	const now = DateTime.toDateUtc(DateTime.makeUnsafe(nowMs))
	return {
		startMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
		endMs: Date.UTC(now.getUTCFullYear(), Num.increment(now.getUTCMonth()), 1),
	}
}

/**
 * Everything the page needs about this cycle's spend. Returns null only when the
 * customer hasn't loaded — a customer with no plan still has a model (zero base,
 * real usage), because the page must show usage before it shows a bill.
 */
export function buildSpendModel({
	customer,
	plans,
	usage,
	nowMs,
}: {
	readonly customer: BillingCustomer | undefined
	readonly plans: ReadonlyArray<CatalogPlan> | undefined
	readonly usage: BillingUsage["total"] | undefined
	readonly nowMs: number
}): SpendModel | null {
	if (!customer) return null

	const catalog = plans ?? []
	const activeSub = Arr.findFirst(customer.subscriptions, (sub) => isActivePlanSubscription(sub))
	// The customer's own plan wins over the catalog — see `resolveSubscriptionPlan`.
	// This is what makes usage-based pricing correct on a custom plan.
	const basePlan = Option.match(activeSub, {
		onNone: () => null,
		onSome: (sub) => resolveSubscriptionPlan(sub, catalog),
	})
	// An add-on we cannot resolve stays a charge (unpriced) so the spend reads as partial.
	const addOnSubs = Arr.map(
		Arr.filter(customer.subscriptions, (sub) => sub.addOn === true && sub.status === "active"),
		(sub) => ({ sub, plan: resolveSubscriptionPlan(sub, catalog) }),
	)
	const addOns = Arr.flatMap(addOnSubs, ({ plan }) => (plan === null ? [] : [plan]))
	const charges: BaseCharge[] = Option.match(activeSub, {
		onNone: () => [],
		onSome: (sub) => [
			chargeOf("plan", sub, basePlan),
			...Arr.map(addOnSubs, ({ sub: addOn, plan }) => chargeOf("addOn", addOn, plan)),
			...monitorCharge(customer, basePlan),
		],
	})

	// A plan we can't price (neither expanded nor in the catalog) must read as
	// partial rather than as a $0 base. Quantity multiplies, as on the invoice.
	const baseDollars = Option.isNone(activeSub)
		? 0
		: !isPricedPlan(basePlan)
			? null
			: Arr.reduce(charges, 0, (sum, charge) => Num.sum(sum, charge.dollars ?? 0))

	const pricing: Record<string, FeatureUsagePricing> = {}
	const billingUnitsByFeature: Record<string, number> = {}
	for (const featureId of SPEND_FEATURES) {
		const balance = customer.balances?.[featureId]
		const item = Option.getOrUndefined(
			Arr.findFirst(basePlan?.items ?? [], (entry) => entry.featureId === featureId),
		)
		// The catalog quotes `amount` per `billingUnits` (e.g. $0.05 per 1,000
		// events); every consumer here prices ONE unit, so normalize once.
		const rawBillingUnits = item?.price?.billingUnits ?? 1
		const billingUnits = rawBillingUnits > 0 ? rawBillingUnits : 1
		billingUnitsByFeature[featureId] = billingUnits
		const amount = item?.price?.amount
		const overageAllowed = balance?.overageAllowed
		const overageLimit = spendLimitFor(customer, featureId)?.overageLimit
		pricing[featureId] = {
			used: meteredUsage(balance, usage?.[featureId]?.sum),
			included: balance?.granted ?? item?.included ?? null,
			ratePerUnit: amount == null ? null : Num.divideUnsafe(amount, billingUnits),
			unlimited: balance?.unlimited === true,
			// A hard-capped feature bills no overage — see `billsOverage`.
			...Option.match(Option.fromUndefinedOr(overageAllowed), {
				onNone: () => undefined,
				onSome: (overageAllowed) => ({ overageAllowed }),
			}),
			...Option.match(Option.fromUndefinedOr(overageLimit), {
				onNone: () => undefined,
				onSome: (overageLimit) => ({ overageLimit }),
			}),
		}
	}

	const spend = cycleSpend({ baseDollars, features: pricing })
	const hasUnpricedExtra = Arr.some(charges, (charge) => charge.kind !== "plan" && charge.dollars === null)

	// Every SPEND_FEATURES id was priced above, so no feature is dropped here.
	const features: FeatureSpend[] = Arr.flatMap(SPEND_FEATURES, (featureId) => {
		const entry = pricing[featureId]
		if (entry === undefined) return []
		const overUnits =
			entry.unlimited || entry.included == null
				? 0
				: Num.ReducerMax.combine(0, Num.subtract(entry.used, entry.included))
		return [
			{
				...entry,
				featureId,
				label: FEATURE_LABELS[featureId],
				billingUnits: billingUnitsByFeature[featureId] ?? 1,
				overageUnits: overUnits,
				overageCents: spend.overageByFeature[featureId] ?? 0,
			},
		]
	})

	const topDriver = Arr.reduce<FeatureSpend, FeatureSpend | null>(features, null, (best, feature) =>
		feature.overageCents > 0 && (best === null || feature.overageCents > best.overageCents)
			? feature
			: best,
	)

	const cycle = cycleWindow(customer, nowMs)
	const cycleDays = Num.ReducerMax.combine(
		1,
		Num.round(Num.divideUnsafe(Num.subtract(cycle.endMs, cycle.startMs), DAY_MS), 0),
	)
	const elapsedMs = Num.ReducerMax.combine(
		0,
		Num.subtract(Num.ReducerMin.combine(nowMs, cycle.endMs), cycle.startMs),
	)
	const dayOfCycle = Num.ReducerMin.combine(
		cycleDays,
		Num.increment(Math.floor(Num.divideUnsafe(elapsedMs, DAY_MS))),
	)

	return {
		currency: "usd",
		baseCents: spend.baseCents,
		overageCents: spend.overageCents,
		spendCents: spend.totalCents,
		projectedCents: projectCycleSpend({
			baseDollars,
			features: pricing,
			cycleUsage: Rec.fromEntries(Arr.map(SPEND_FEATURES, (id) => [id, usage?.[id]?.sum ?? undefined])),
			elapsedMs,
			totalMs: Num.subtract(cycle.endMs, cycle.startMs),
		}),
		partial: spend.partial || hasUnpricedExtra,
		features,
		topDriver,
		cycle: { ...cycle, nowMs },
		dayOfCycle,
		cycleDays,
		planName:
			basePlan?.name ?? Option.getOrNull(Option.flatMapNullishOr(activeSub, (sub) => sub.plan?.name)),
		basePlan,
		addOns,
		// The no-card trial is never in the catalog, and is not a custom plan for it.
		isCustomPlan: Option.exists(
			activeSub,
			(sub) =>
				sub.planId !== TRIAL_PLAN_ID &&
				!Arr.some(catalog, (plan) => plan.id === sub.planId && !plan.addOn),
		),
		endsAtMs: Option.getOrNull(
			Option.flatMapNullishOr(activeSub, (sub) =>
				sub.canceledAt == null ? null : sub.currentPeriodEnd,
			),
		),
		charges,
	}
}

export interface CostLine {
	readonly key: string
	readonly label: string
	readonly detail: string
	/** Null when the plan cannot be priced: the line is listed but not itemized. */
	readonly cents: number | null
}

/** "Logs, traces and product events": a feature list as one sentence-case phrase. */
const joinFeatureLabels = (labels: ReadonlyArray<string>): string => {
	// Lowercase the leading word only, and never an acronym: "AI credits" stays as is.
	const lower = Arr.map(labels, (label) =>
		/^[A-Z]{2}/.test(label) ? label : `${Str.toLowerCase(Str.slice(0, 1)(label))}${Str.slice(1)(label)}`,
	)
	const phrase =
		lower.length <= 1
			? (lower[0] ?? "")
			: `${Arr.join(lower.slice(0, -1), ", ")} and ${lower[Num.decrement(lower.length)]}`
	return `${Str.toUpperCase(Str.slice(0, 1)(phrase))}${Str.slice(1)(phrase)}`
}

/**
 * The cost breakdown, read off the spend model so its lines always sum to
 * `spendCents`: the plan, each add-on, extra monitors, and one usage overage line. The plan line
 * absorbs rounding so the fixed fees sum to `baseCents` exactly.
 */
export function costBreakdown(model: SpendModel): ReadonlyArray<CostLine> {
	const detailOf = (charge: BaseCharge) =>
		charge.interval === null ? "Base price" : `Base price per ${charge.interval}`
	// An unpriceable plan leaves `baseCents` at 0, so no fixed fee can be itemized.
	const baseKnown = isPricedPlan(model.basePlan)
	const extraLines = Arr.map(
		Arr.filter(model.charges, (charge) => charge.kind !== "plan"),
		(charge) => ({
			key: charge.key,
			label: charge.kind === "monitors" ? charge.name : `${sentenceCasePlanName(charge.name)} add-on`,
			detail: charge.kind === "monitors" ? "Per monitor per month" : detailOf(charge),
			cents:
				baseKnown && charge.dollars !== null ? Num.round(Num.multiply(charge.dollars, 100), 0) : null,
		}),
	)
	const planLine = Arr.map(
		Arr.fromOption(Arr.findFirst(model.charges, (charge) => charge.kind === "plan")),
		(plan) => ({
			key: plan.key,
			label: `${sentenceCasePlanName(plan.name)} plan`,
			detail: detailOf(plan),
			cents: baseKnown
				? Num.subtract(
						model.baseCents,
						Arr.reduce(extraLines, 0, (sum, line) => Num.sum(sum, line.cents ?? 0)),
					)
				: null,
		}),
	)
	const drivers = Arr.filter(model.features, (feature) => feature.overageCents > 0)
	return [
		...planLine,
		...extraLines,
		{
			key: "overage",
			label: "Usage overage",
			detail:
				drivers.length === 0
					? "Nothing past what's included so far"
					: `${joinFeatureLabels(Arr.map(drivers, (feature) => feature.label))} past what's included, per feature in Usage`,
			cents: model.overageCents,
		},
	]
}

export interface CumulativePoint {
	readonly date: string
	/** Epoch ms at the start of this UTC day. */
	readonly dayMs: number
	/**
	 * Cumulative dollars, by band, at the end of this day. `null` on days that
	 * haven't happened: the stacked area has to STOP at today rather than run flat
	 * to the end of the cycle, which would read as "spend stops here".
	 */
	readonly base: number | null
	readonly logs: number | null
	readonly traces: number | null
	readonly metrics: number | null
	readonly profiles: number | null
	readonly storage_traces: number | null
	readonly storage_logs: number | null
	readonly storage_metrics: number | null
	readonly storage_profiles: number | null
	readonly browser_sessions: number | null
	readonly product_events: number | null
	readonly ai_credits: number | null
	/** Cumulative total so far, for the tooltip. `null` for future days. */
	readonly total: number | null
	/**
	 * The projection line: defined only at today (today's actual total) and at the
	 * final day of the cycle (the projected total), so a straight dashed segment
	 * connects where spend is to where it lands.
	 */
	readonly projected: number | null
	/** True for days that haven't happened yet. */
	readonly future: boolean
}

/**
 * Cumulative spend by feature, day by day.
 *
 * Overage only accrues after the included allotment is crossed, so this walks
 * the daily volumes forward and prices each day's *incremental* over-allotment
 * units. Charting each day's raw volume × rate instead would bill the first
 * (included) GB of the cycle and the chart would start above zero.
 *
 * The base fee is a flat band from day 1: it's owed on day 1, and drawing it as
 * an accruing slope would tell the customer their subscription is metered.
 *
 * The daily *shape* comes from the warehouse, but the cycle *total* comes from
 * the billing provider's meter — the number the invoice is built from. Those two
 * can disagree (a metering gap, a backfill, a replayed export), so each feature's
 * series is scaled to land on the metered total. Without that, the chart's last
 * point contradicts the "spend so far" KPI directly above it, and the customer
 * has no way to tell which one is their bill.
 *
 * AI credits are not ingest, so their daily shape comes from the billing provider's own
 * events (`aiDaily`); until that loads, the band stays flat.
 */
export function buildCumulativeSeries({
	daily,
	aiDaily,
	model,
}: {
	readonly daily: DailySpendResponse | undefined
	readonly aiDaily?: AiCreditUsageResponse | undefined
	readonly model: SpendModel
}): ReadonlyArray<CumulativePoint> {
	if (!daily || daily.days.length === 0) return []

	const baseDollars = Num.divideUnsafe(model.baseCents, 100)
	const aiCreditsByDate = new Map(Arr.map(aiDaily?.days ?? [], (day) => [day.date, day.credits] as const))

	const todayDayMs = Num.multiply(Math.floor(Num.divideUnsafe(model.cycle.nowMs, DAY_MS)), DAY_MS)
	const storedDay = (day: DailySpendResponse["days"][number]) =>
		parseWarehouseDateTime(`${day.date}T00:00:00Z`) > todayDayMs ? 0 : 1
	const volumes = {
		logs: (day) => day.logsGB,
		traces: (day) => day.tracesGB,
		metrics: (day) => day.metricsGB,
		profiles: (day) => day.profilesGB ?? 0,
		// Storage has no daily volume in the warehouse: a flat shape, scaled to the metered total.
		storage_traces: storedDay,
		storage_logs: storedDay,
		storage_metrics: storedDay,
		storage_profiles: storedDay,
		browser_sessions: (day) => day.browserSessions,
		product_events: (day) => day.productEvents ?? 0,
		ai_credits: (day) => aiCreditsByDate.get(day.date) ?? 0,
	} satisfies Record<SpendFeatureId, (day: DailySpendResponse["days"][number]) => number>
	const volumeOf = (day: DailySpendResponse["days"][number], featureId: SpendFeatureId): number =>
		volumes[featureId](day)

	const byFeature = new Map<
		SpendFeatureId,
		{ used: number; included: number; rate: number; scale: number }
	>()
	for (const feature of model.features) {
		const warehouseTotal = Arr.reduce(daily.days, 0, (sum, day) =>
			Num.sum(sum, volumeOf(day, feature.featureId)),
		)
		byFeature.set(feature.featureId, {
			used: 0,
			included: feature.unlimited
				? Number.POSITIVE_INFINITY
				: (feature.included ?? Number.POSITIVE_INFINITY),
			rate: feature.ratePerUnit ?? 0,
			// Only scale when both sides have something to compare; otherwise the
			// warehouse shape stands on its own.
			scale:
				warehouseTotal > 0 && feature.used > 0 ? Num.divideUnsafe(feature.used, warehouseTotal) : 1,
		})
	}

	const accrued: Record<SpendFeatureId, number> = {
		logs: 0,
		traces: 0,
		metrics: 0,
		profiles: 0,
		storage_traces: 0,
		storage_logs: 0,
		storage_metrics: 0,
		storage_profiles: 0,
		browser_sessions: 0,
		product_events: 0,
		ai_credits: 0,
	} satisfies Record<SpendFeatureId, number>

	const todayMs = Num.multiply(Math.floor(Num.divideUnsafe(model.cycle.nowMs, DAY_MS)), DAY_MS)
	const lastDay = daily.days[Num.decrement(daily.days.length)]
	const lastDayMs = lastDay !== undefined ? parseWarehouseDateTime(`${lastDay.date}T00:00:00Z`) : todayMs
	const projectedTotal = Num.divideUnsafe(model.projectedCents, 100)

	return Arr.map(daily.days, (day) => {
		const dayMs = parseWarehouseDateTime(`${day.date}T00:00:00Z`)
		const future = dayMs > todayMs

		if (!future) {
			for (const featureId of SPEND_FEATURES) {
				const state = byFeature.get(featureId)
				if (!state) continue
				const before = Num.ReducerMax.combine(0, Num.subtract(state.used, state.included))
				state.used = Num.sum(state.used, Num.multiply(volumeOf(day, featureId), state.scale))
				const after = Num.ReducerMax.combine(0, Num.subtract(state.used, state.included))
				accrued[featureId] = Num.sum(
					accrued[featureId],
					Num.multiply(Num.subtract(after, before), state.rate),
				)
			}
		}

		const total = Arr.reduce(SPEND_FEATURES, baseDollars, (sum, featureId) =>
			Num.sum(sum, accrued[featureId]),
		)

		// Two anchors only. Recharts joins them into one straight dashed segment,
		// which is the honest shape for a linear projection — a curve through
		// interpolated points would imply we know the days in between.
		const projected =
			dayMs === todayMs ? total : dayMs === lastDayMs && lastDayMs > todayMs ? projectedTotal : null

		return {
			date: day.date,
			dayMs,
			base: future ? null : baseDollars,
			logs: future ? null : accrued.logs,
			traces: future ? null : accrued.traces,
			metrics: future ? null : accrued.metrics,
			profiles: future ? null : accrued.profiles,
			storage_traces: future ? null : accrued.storage_traces,
			storage_logs: future ? null : accrued.storage_logs,
			storage_metrics: future ? null : accrued.storage_metrics,
			storage_profiles: future ? null : accrued.storage_profiles,
			browser_sessions: future ? null : accrued.browser_sessions,
			product_events: future ? null : accrued.product_events,
			ai_credits: future ? null : accrued.ai_credits,
			total: future ? null : total,
			projected,
			future,
		}
	})
}
