import type { CatalogPlan, CatalogPlanItem } from "@maple/domain/http"
import {
	AI_CREDITS_FEATURE_ID,
	isAdvertisedPricingFeature,
	planBrandOf,
	SAFESIGHT_TEAM_DEVELOPERS,
	SAFESIGHT_TEAM_PLAN_ID,
} from "@maple/domain/billing"
import type { BrandId } from "@maple/domain/brand"
import { formatCurrency } from "@maple/domain/format"
import { formatCount, formatQuoteUnits, quoteUnits } from "../kit/billing/usage"
import type { IconName } from "@maple/views/ui/icon.helpers"
import { Array as Arr, Option, String as Str } from "effect"
import { replaceWith } from "@maple/strings"

// The data side of `PricingCards`: which plans show, their prices, metered rows and buttons.

export const FEATURE_ICONS = new Map<string, IconName>([
	["logs", "FileIcon"],
	["traces", "PulseIcon"],
	["metrics", "ChartLineIcon"],
	["profiles", "FireIcon"],
	["browser_sessions", "PlayRotateClockwiseIcon"],
	["product_events", "GlobePointerIcon"],
	["ai_credits", "SquareSparkleIcon"],
	["developers", "UsersIcon"],
	["repositories", "BranchForkIcon"],
	["cloud_accounts", "CloudNodesIcon"],
])

const DATA_FEATURE_LABELS = new Map<string, string>([
	["logs", "Logs"],
	["traces", "Traces"],
	["metrics", "Metrics"],
	["profiles", "Profiles"],
	["browser_sessions", "Browser sessions"],
	["product_events", "Product events"],
	["ai_credits", "AI usage"],
])

const COUNT_UNITS = new Map<string, string>([
	["browser_sessions", "sessions"],
	["product_events", "events"],
])

export const PLATFORM_FEATURE_ICONS = new Map<string, IconName>([
	["clock", "ClockIcon"],
	["grid", "GridIcon"],
	["bell", "BellIcon"],
	["code", "CodeIcon"],
	["shield", "ShieldIcon"],
	["radar", "RadarIcon"],
	["laptop", "LaptopIcon"],
	["key", "KeyIcon"],
	["check", "ShieldCheckIcon"],
])

/** The plans a build sells, as cards: base plans of its own brand. Maple's never reach Safesight. */
export const offeredPlans = (plans: ReadonlyArray<CatalogPlan>, brand: BrandId): ReadonlyArray<CatalogPlan> =>
	Arr.filter(plans, (plan) => !plan.addOn && !plan.autoEnable && planBrandOf(plan.id) === brand)

/** Enterprise is a Maple card; Safesight sells its one plan. */
export const showsEnterpriseCard = (brand: BrandId): boolean => brand === "maple"

export const getPlanSlug = (plan: CatalogPlan): string => {
	if (plan.autoEnable) return "starter"
	if (plan.id === SAFESIGHT_TEAM_PLAN_ID) return "safesight"
	const id = Str.toLowerCase(plan.id)
	if (id === "starter" || id === "startup") return id
	const name = Str.toLowerCase(plan.name)
	if (name === "starter" || name === "startup") return name
	return "startup"
}

export const getPlanPrice = (plan: CatalogPlan): { readonly price: string; readonly interval?: string } => {
	if (plan.autoEnable) return { price: "$0" }
	if (plan.price) {
		return plan.price.interval
			? { price: `$${plan.price.amount}`, interval: `/${plan.price.interval}` }
			: { price: `$${plan.price.amount}` }
	}
	return { price: plan.name }
}

const formatIncludedUsage = (item: CatalogPlanItem): string => {
	if (item.unlimited) return "Unlimited"
	if (item.featureId === "ai_credits" && item.included != null)
		return `${formatCurrency(item.included, "usd")} included`
	if (item.included != null)
		return `${formatCount(item.included)} ${COUNT_UNITS.get(item.featureId) ?? "GB"}`
	return ""
}

// A one-decimal dollar amount reads as cents: "$0.3" becomes "$0.30"; "$5" and "$0.002" stay.
const padCents = (text: string): string =>
	replaceWith(text, /\$(\d+)\.(\d)(?!\d)/g, (_, dollars = "", tenths = "") => `$${dollars}.${tenths}0`)

const normalizeDetailText = (text: string): string =>
	padCents(Str.replace(/\bper\s+(?:[\d,]+\s+)?(?:logs?|traces?|metrics?|profiles?)\b/i, "per GB")(text))

/** Autumn words the rate per billing block; events are quoted per million, in its style. */
const formatDetail = (item: CatalogPlanItem): string | undefined => {
	const amount = item.price?.amount
	const billingUnits = item.price?.billingUnits ?? 1
	const unit = COUNT_UNITS.get(item.featureId)
	const quote = quoteUnits(item.featureId, billingUnits)
	if (amount != null && unit !== undefined && quote !== billingUnits && billingUnits > 0) {
		const perQuote = (amount / billingUnits) * quote
		return padCents(`then $${Number(perQuote.toPrecision(6))} per ${formatQuoteUnits(quote)} ${unit}`)
	}
	return item.display?.secondaryText ? normalizeDetailText(item.display.secondaryText) : undefined
}

export const ENTERPRISE_DATA_FEATURES: ReadonlyArray<FeatureRow> = [
	{ featureId: "logs", label: "Logs", value: "Custom", detail: null },
	{ featureId: "traces", label: "Traces", value: "Custom", detail: null },
	{ featureId: "metrics", label: "Metrics", value: "Custom", detail: null },
	{ featureId: "browser_sessions", label: "Browser sessions", value: "Custom", detail: null },
	{ featureId: "product_events", label: "Product events", value: "Custom", detail: null },
]

export type Scenario = "new" | "active" | "scheduled" | "upgrade" | "downgrade"

export const getScenario = (plan: CatalogPlan): Scenario => {
	const eligibility = plan.customerEligibility
	if (!eligibility) return "new"
	if (eligibility.status === "active") return "active"
	if (eligibility.status === "scheduled") return "scheduled"
	return eligibility.attachAction === "upgrade"
		? "upgrade"
		: eligibility.attachAction === "downgrade"
			? "downgrade"
			: "new"
}

export type ButtonConfig = Readonly<{
	label: string
	variant: "secondary" | "default" | "outline"
	isDisabled: boolean
}>

export const getButtonConfig = (plan: CatalogPlan): ButtonConfig => {
	switch (getScenario(plan)) {
		case "active":
			return { label: "Current plan", variant: "secondary", isDisabled: true }
		case "scheduled":
			return { label: "Scheduled", variant: "secondary", isDisabled: true }
		case "upgrade":
			return { label: "Upgrade", variant: "default", isDisabled: false }
		case "downgrade":
			return { label: "Downgrade", variant: "outline", isDisabled: false }
		case "new":
			return { label: "Subscribe", variant: "outline", isDisabled: false }
	}
}

export type FeatureRow = Readonly<{ featureId: string; label: string; value: string; detail: string | null }>

/** The card's "included" heading: Maple plans list data, Safesight's its team and credit. */
export const getIncludedLabel = (plan: CatalogPlan): string =>
	planBrandOf(plan.id) === "safesight" ? "Included" : "Data included"

const aiCreditRow = (item: CatalogPlanItem): ReadonlyArray<FeatureRow> =>
	item.included == null
		? []
		: [
				{
					featureId: AI_CREDITS_FEATURE_ID,
					label: "AI credit",
					value: `${formatCurrency(item.included, "usd")} a month`,
					detail:
						item.price?.amount == null
							? null
							: `then ${formatCurrency(item.price.amount, "usd")} per credit`,
				},
			]

/** Safesight Team's rows: seats and coverage from the plan terms, the AI credit from the catalog. */
const safesightRows = (plan: CatalogPlan): ReadonlyArray<FeatureRow> => [
	{
		featureId: "developers",
		label: "Developers",
		value: `Up to ${SAFESIGHT_TEAM_DEVELOPERS}`,
		detail: null,
	},
	{ featureId: "repositories", label: "Repositories", value: "Unlimited", detail: null },
	{ featureId: "cloud_accounts", label: "Cloud accounts", value: "Unlimited", detail: null },
	...Option.match(
		Arr.findFirst(plan.items, (item) => item.featureId === AI_CREDITS_FEATURE_ID),
		{ onNone: () => [], onSome: aiCreditRow },
	),
]

export const getFeatureRows = (plan: CatalogPlan): ReadonlyArray<FeatureRow> =>
	planBrandOf(plan.id) === "safesight" ? safesightRows(plan) : mapleRows(plan)

const mapleRows = (plan: CatalogPlan): ReadonlyArray<FeatureRow> =>
	Arr.map(
		Arr.filter(plan.items, (item) => isAdvertisedPricingFeature(item.featureId)),
		(item) => {
			const detail = formatDetail(item)
			return {
				featureId: item.featureId,
				label: DATA_FEATURE_LABELS.get(item.featureId) ?? item.feature?.name ?? item.featureId,
				value: formatIncludedUsage(item),
				detail: detail ?? null,
			}
		},
	)
