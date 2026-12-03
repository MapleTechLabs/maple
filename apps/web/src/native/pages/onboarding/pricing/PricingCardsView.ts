// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Onboarding's pricing cards: skeletons while the catalog loads, its error row, or the plan grid. */
import type { Html } from "@effect/ui/html"
import { planBrandOf, TRIAL_DURATION_DAYS, TRIAL_PLAN_ID, TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import type { BrandId } from "@maple/domain/brand"
import { BRAND } from "../../../../platform/brand"
import type { CatalogPlan } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Card, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle } from "@maple/views/kit/Card"
import { Badge, SubtleSeparator } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { eyebrowVariants } from "@maple/views/ui/eyebrow.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { getPlanDescription, getPlanFeatures } from "../../../model/kit/billing/plans"
import { ENTERPRISE_CONTACT_URL, offerFor } from "../../../model/onboarding/pricing-cards"
import {
	ENTERPRISE_DATA_FEATURES,
	FEATURE_ICONS,
	type FeatureRow,
	getButtonConfig,
	getFeatureRows,
	getIncludedLabel,
	getPlanPrice,
	getPlanSlug,
	getScenario,
	offeredPlans,
	PLATFORM_FEATURE_ICONS,
	showsEnterpriseCard,
} from "../../../model/onboarding/pricing-plans"
import { ComplianceLine } from "../../../kit/ComplianceLine"
import { type Offer, PricingMessage, type PricingModel } from "./messages"

type H = Html.H<PricingMessage>

// Below `sm` the cards stack, so a card's action sits under its price, above the feature lists
// (a phone showed only features before the button), and is 44px tall.
const CARD_PANEL_CLASS = "flex flex-col gap-5 flex-1 max-sm:order-last max-sm:pb-4"
const CARD_FOOTER_CLASS = "mt-auto flex-col gap-2 items-stretch"
const CARD_ACTION_CLASS = "w-full max-sm:h-11"
/** Two lines from `sm` up, so side-by-side cards line up; stacked cards need no filler. */
const CARD_DESCRIPTION_CLASS =
	"mt-2 sm:min-h-[2lh] font-display text-sm leading-relaxed text-muted-foreground"

const LoadingCard = (h: H) =>
	Card(h).children(
		CardHeader(h).children(
			Skeleton(h, { className: "h-3 w-16" }),
			Skeleton(h, { className: "mt-2 h-7 w-24" }),
			Skeleton(h, { className: "mt-1 h-3 w-32" }),
		),
		CardPanel(h, "space-y-3").children(
			Skeleton(h, { className: "h-3 w-20" }),
			Arr.makeBy(3, () => Skeleton(h, { className: "h-4 w-full" })),
			Skeleton(h, { className: "mt-2 h-px w-full" }),
			Skeleton(h, { className: "h-3 w-24" }),
			Arr.makeBy(6, () => Skeleton(h, { className: "h-3.5 w-full" })),
		),
		CardFooter(h).children(Skeleton(h, { className: "h-8 w-full" })),
	)

const DataRow = (h: H, feature: FeatureRow, isDetailed: boolean) => {
	const iconName = FEATURE_ICONS.get(feature.featureId)
	const value = Typography(h, { tone: "foreground", weight: "semibold", numeric: true }).children(
		feature.value,
	)
	return HStack(h, { align: "center", justify: "between", className: "min-h-10 text-sm" }).children(
		HStack(h, { gap: "2.5", align: "center", className: "text-muted-foreground" }).children(
			iconName !== undefined && Icon(h, iconName, { className: "size-4" }),
			Typography(h, { weight: "medium" }).children(feature.label),
		),
		isDetailed
			? h.div
					.class("text-right")
					.children(
						value,
						feature.detail !== null &&
							h.p
								.class("text-foreground-subtle text-3xs mt-0.5 font-medium")
								.children(feature.detail),
					)
			: value,
	)
}

const DataIncluded = (h: H, label: string, rows: ReadonlyArray<FeatureRow>, isDetailed: boolean) =>
	h.div.children(
		Eyebrow(h, { className: "mb-3", as: "div" }, [label]),
		h.div.class("space-y-2.5").children(Arr.map(rows, (row) => DataRow(h, row, isDetailed))),
	)

const PlatformFeatures = (h: H, slug: string) =>
	h.div.children(
		Eyebrow(h, { className: "mb-3", as: "div" }, ["Platform features"]),
		h.div.class("space-y-2.5").children(
			Arr.map(getPlanFeatures(slug), (feature) =>
				HStack(h, { gap: "2.5", align: "start", className: "text-sm" }).children(
					Icon(h, PLATFORM_FEATURE_ICONS.get(feature.icon) ?? "CircleCheckIcon", {
						className: "text-foreground-subtle size-4 shrink-0 mt-0.5",
					}),
					Typography(h, { tone: "muted", className: "leading-snug" }).children(feature.label),
					Boolean(feature.value) &&
						h.span
							.class("font-semibold tabular-nums text-xs ml-auto shrink-0")
							.children(feature.value),
				),
			),
		),
	)

const PriceLine = (h: H, price: string, interval: string | undefined) =>
	HStack(h, { gap: "1", align: "baseline", className: "mt-3" }).children(
		h.span.class("text-3xl font-semibold tracking-tight tabular-nums").children(price),
		interval !== undefined && Eyebrow(h, { variant: "label", className: "ml-1" }, [interval]),
	)

/**
 * One plan's card; trial and status badges for an active plan are the settings page's concern.
 * Under the `Trial` offer a new plan's button starts the no-card trial instead of a checkout.
 */
const PlanCard = (h: H, plan: CatalogPlan, loadingPlanId: string | null, offer: Offer) => {
	const scenario = getScenario(plan)
	const isActive = scenario === "active"
	const isUpgrade = !isActive && scenario === "upgrade"
	const isTrialOffer = offer === "Trial" && scenario === "new"
	const { price, interval } = getPlanPrice(plan)
	const features = getFeatureRows(plan)
	const config = getButtonConfig(plan)
	const attachPlanId = isTrialOffer ? TRIAL_PLAN_ID : plan.id
	// Safesight sells one plan, so its card carries the primary action.
	const isFeatured = isTrialOffer || (planBrandOf(plan.id) === "safesight" && scenario === "new")
	const highlight = isTrialOffer ? `${TRIAL_DURATION_DAYS} days free` : isUpgrade ? "Recommended" : null
	return Card(
		h,
		cn(
			"flex flex-col",
			isActive && "bg-surface-strong",
			(isUpgrade || isFeatured) && "bg-surface-sunken ring-1 ring-primary-a3",
		),
	).children(
		CardHeader(h).children(
			HStack(h, { gap: "2", justify: "between" }).children(
				CardTitle(h, cn(eyebrowVariants(), isUpgrade && "text-primary")).children(plan.name),
				isActive
					? Badge(h, { variant: "secondary", size: "xs" }).children("Current")
					: highlight !== null && Badge(h, { variant: "live", size: "xs" }).children(highlight),
			),
			PriceLine(h, price, interval),
			CardDescription(h, CARD_DESCRIPTION_CLASS).children(
				plan.description ?? getPlanDescription(getPlanSlug(plan)),
			),
		),
		CardPanel(h, CARD_PANEL_CLASS).children(
			features.length > 0 && DataIncluded(h, getIncludedLabel(plan), features, true),
			SubtleSeparator(h, "horizontal"),
			PlatformFeatures(h, getPlanSlug(plan)),
		),
		CardFooter(h, CARD_FOOTER_CLASS).children(
			Button(
				h,
				{
					variant: isFeatured ? "default" : config.variant,
					isLoading: loadingPlanId === attachPlanId,
					isDisabled: config.isDisabled,
					className: CARD_ACTION_CLASS,
				},
				[isTrialOffer ? `Start ${TRIAL_DURATION_DAYS}-day free trial` : config.label],
			).on("click", PricingMessage.ClickedPlan({ planId: attachPlanId })),
			isTrialOffer &&
				Typography(h, {
					size: "2xs",
					tone: "muted",
					numeric: true,
					as: "p",
					className: "text-center",
				}).children(`No credit card needed · ${TRIAL_SIGNAL_GB} GB per signal during the trial`),
		),
	)
}

/** Enterprise as a peer card, so the grid stays balanced. */
const EnterpriseCard = (h: H) =>
	Card(h, "flex flex-col").children(
		CardHeader(h).children(
			HStack(h, { gap: "2", justify: "between" }).children(
				CardTitle(h, eyebrowVariants()).children("Enterprise"),
			),
			PriceLine(h, "Custom", undefined),
			CardDescription(h, CARD_DESCRIPTION_CLASS).children(
				"For high-volume teams with custom retention, compliance, and dedicated support.",
			),
		),
		CardPanel(h, CARD_PANEL_CLASS).children(
			DataIncluded(h, "Data included", ENTERPRISE_DATA_FEATURES, false),
			SubtleSeparator(h, "horizontal"),
			PlatformFeatures(h, "enterprise"),
		),
		CardFooter(h, CARD_FOOTER_CLASS).children(
			// A real link: a tab opened from a Command can be blocked, and the page cannot tell.
			LinkButton(
				h,
				{ href: ENTERPRISE_CONTACT_URL, variant: "outline", className: CARD_ACTION_CLASS },
				["Talk to founder", Icon(h, "ExternalLinkIcon", { size: 12 })],
			).attrs({
				target: "_blank",
				rel: "noopener noreferrer",
				"aria-label": "Talk to founder (opens a new tab)",
			}),
		),
	)

/** A lone card stays card-width instead of stretching across the page. */
const gridClass = (totalCards: number): string =>
	cn(
		"grid grid-cols-1 gap-4",
		totalCards === 1 && "mx-auto w-full max-w-md",
		totalCards === 2 && "sm:grid-cols-2",
		totalCards >= 3 && "sm:grid-cols-2 lg:grid-cols-3",
	)

/** The plans offered, then Enterprise as a peer card where the brand sells it. */
export const PlanCards = (
	h: H,
	plans: ReadonlyArray<CatalogPlan>,
	loadingPlanId: string | null,
	offer: Offer,
	brand: BrandId = BRAND.id,
) => {
	const hasEnterprise = showsEnterpriseCard(brand)
	// Before the plan is published, or after a rename: say so instead of an empty grid.
	if (plans.length === 0 && !hasEnterprise)
		return EmptyMessage(h, { bordered: true, prose: true, className: "mx-auto max-w-md" }).children(
			"No plan is open for sign-up right now. Reload in a few minutes, or write to support if it stays this way.",
		)
	return h.div.class(gridClass(plans.length + (hasEnterprise ? 1 : 0))).children(
		Arr.map(plans, (plan) => PlanCard(h, plan, loadingPlanId, offer)),
		hasEnterprise && EnterpriseCard(h),
	)
}

/** Back from Stripe, before Autumn has the plan; the offer is withheld. */
const CheckoutConfirming = (h: H) =>
	Panel(h, { className: "mx-auto max-w-md items-center gap-3 px-6 py-10 text-center" })
		.attrs({ role: "status", "aria-live": "polite" })
		.children(
			Spinner(h, "size-5"),
			Typography(h, { size: "sm", weight: "medium", as: "p" }).children(
				"Confirming your subscription…",
			),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"Stripe is letting us know your checkout finished. This usually takes a few seconds; there's nothing else to click.",
			),
		)

/** The wait gave up, so a slow sync does not read as a failure. */
const CheckoutTimedOut = (h: H) =>
	Panel(h, {
		tone: "muted",
		className: typographyClass({ size: "sm", tone: "muted", className: "px-4 py-3" }),
	})
		.attr("role", "status")
		.children(
			"We haven't heard back from Stripe yet. If you completed checkout, your plan will appear here shortly; there's no need to subscribe again. If you left checkout, ",
			"pick a plan below",
			".",
		)

const LoadingGrid = (h: H) => {
	const count = showsEnterpriseCard(BRAND.id) ? 2 : 1
	return h.div.class(gridClass(count)).children(...Array.from({ length: count }, () => LoadingCard(h)))
}

const PlansGrid = (h: H, plans: ReadonlyArray<CatalogPlan>, model: PricingModel, offer: Offer) =>
	h.div
		.class("space-y-6")
		.children(
			model.checkoutReturn === "TimedOut" && CheckoutTimedOut(h),
			PlanCards(h, offeredPlans(plans, BRAND.id), model.loadingPlanId, offer),
			ComplianceLine(h),
		)

/** The catalog as read: `null` while it loads, its failure, or its plans. */
export type Catalog =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; plans: ReadonlyArray<CatalogPlan> }>

export const PricingCardsView = (h: H, model: PricingModel, catalog: Catalog, buildOffer: Offer) => {
	const offer = offerFor(buildOffer, BRAND.id)
	return model.checkoutReturn === "Confirming"
		? CheckoutConfirming(h)
		: catalog._tag === "Loading"
			? LoadingGrid(h)
			: catalog._tag === "Failed"
				? ErrorState(h, {
						title: "Unable to load pricing plans",
						failure: catalog.failure,
						variant: "row",
					})
				: PlansGrid(h, catalog.plans, model, offer)
}
