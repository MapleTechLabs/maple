/** The plan section: the current plan as one row, the picker behind "Compare plans", Enterprise as one line. */
import { APP } from "@/app"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { isPricingCardFeature, STARTUP_PLAN_ID, TRIAL_PLAN_ID } from "@maple/domain/billing"
import type { BillingCustomer, CatalogPlan } from "@maple/domain/http"
import { MAPLE_PRODUCT_ID } from "@maple/domain/product"
import { isStorageFeatureId as isStorageFeature } from "@maple/domain/storage-pricing"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton, SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Option, String as Str } from "effect"
import { getActivePlan, getTrialStatus } from "../../../kit/billing/plan-gating"
import { getPlanFeatures, sentenceCasePlanName } from "../../../kit/billing/plans"
import { formatCount } from "../../../kit/billing/usage"
import { plansOfProduct } from "../../onboarding/model/pricing-plans"
import { featureUnit, type SpendModel } from "./spend"
import { ComplianceLine } from "../../../kit/ComplianceLine"
import { SettingsSection } from "../../../kit/SettingsSection"
import { StatusBadge } from "../../../kit/StatusBadge"
import { type BillingCtx, BillingTabMessage as Msg, failureOf, valueOf } from "./model"

type H = Html.H<Msg>

const ENTERPRISE_CALL_URL = "https://cal.com/david-granzin/30min?overlayCalendar=true"
const CURRENT_PLAN_CAPTION = "Change or cancel it in Manage billing"
const COMPARE_ID = "billing-compare"

/** A hard-capped plan bills nothing past its allotments, so "+ usage" would be untrue. */
const billsUsage = (spend: SpendModel) =>
	Arr.some(spend.features, (feature) => feature.overageAllowed !== false && feature.ratePerUnit !== null)

const priceLabel = (spend: SpendModel): { price: string; suffix: string } => {
	if (spend.basePlan?.id === TRIAL_PLAN_ID) return { price: "$0", suffix: "until the trial ends" }
	const found = Arr.findFirst(spend.charges, (charge) => charge.kind === "plan")
	if (Option.isNone(found) || found.value.dollars === null)
		return { price: "Custom", suffix: "negotiated pricing" }
	const plan = found.value
	const interval = `/${plan.interval ?? "month"}`
	return { price: `$${plan.dollars}`, suffix: billsUsage(spend) ? `${interval} + usage` : interval }
}

const perInterval = (dollars: number | null, interval: string | null | undefined): string =>
	dollars === null ? "Custom" : `$${dollars}/${interval ?? "month"}`

/** One line of the plan list: a name and caption on the left, a price and an optional action on the right. */
const PlanLine = (
	h: H,
	options: Readonly<{
		key: string
		name: View.Content<Msg> | string
		caption: string
		price: View.Content<Msg> | string
		muted?: boolean
		action?: View.Content<Msg>
	}>,
) =>
	HStack(h, { align: "center", justify: "between", wrap: true, className: "gap-x-6 gap-y-1 px-4 py-3" })
		.key(options.key)
		.children(
			VStack(h, { gap: "0.5", shrink: true }).children(
				h.span
					.class(
						cn(
							typographyClass({ size: "sm", weight: "medium" }),
							options.muted === true && "text-muted-foreground",
						),
					)
					.children(options.name),
				Typography(h, { size: "2xs", tone: "muted" }).children(options.caption),
			),
			HStack(h, { gap: "4" }).children(
				h.span
					.class(
						cn(
							typographyClass({ size: "sm", numeric: true }),
							options.muted === true && "text-muted-foreground",
						),
					)
					.children(options.price),
				options.action,
			),
		)

/** The plan, then each add-on it carries with its price, then the add-ons it could take. */
const PlanRow = (h: H, spend: SpendModel, plans: ReadonlyArray<CatalogPlan>, canManage: boolean) => {
	if (spend.planName === null)
		return Panel(h, { padded: true }).children(
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"No active plan. Compare plans to pick one.",
			),
		)
	const { price, suffix } = priceLabel(spend)
	const activeIds = new Set(Arr.map(spend.addOns, (addOn) => addOn.id))
	const available = Arr.filter(plans, (plan) => plan.addOn === true && !activeIds.has(plan.id))
	const activeCharges = Arr.filter(spend.charges, (charge) => charge.kind === "addOn")
	return Panel(h, { divided: true }).children(
		PlanLine(h, {
			key: "plan",
			name: sentenceCasePlanName(spend.planName),
			caption: "Base plan",
			price: HStack(h, { gap: "0.5", align: "baseline", as: "span" }).children(
				price,
				h.span.class("font-sans text-2xs text-muted-foreground").children(suffix),
			),
		}),
		...Arr.map(activeCharges, (charge) =>
			PlanLine(h, {
				key: charge.key,
				name: HStack(h, { gap: "2", as: "span" }).children(
					sentenceCasePlanName(charge.name),
					StatusBadge(h, "active", { size: "sm" }),
				),
				caption: "Add-on, billed with your plan",
				price: perInterval(charge.dollars, charge.interval),
			}),
		),
		...Arr.map(available, (addOn) =>
			PlanLine(h, {
				key: addOn.id,
				name: sentenceCasePlanName(addOn.name),
				caption: "Available add-on",
				price: `+${perInterval(addOn.price?.amount ?? null, addOn.price?.interval)}`,
				muted: true,
				...(canManage && {
					action: Button(h, { variant: "outline", size: "xs" }, ["Add"]).on(
						"click",
						Msg.ClickedCompare(),
					),
				}),
			}),
		),
	)
}

const includedRun = (plan: CatalogPlan): string =>
	Arr.join(
		Arr.flatMap(plan.items, (item) => {
			if (
				!isPricingCardFeature(item.featureId) ||
				item.included === undefined ||
				item.included === null
			)
				return []
			if (item.featureId === "ai_credits") return [`$${formatCount(item.included)} AI usage`]
			const amount = formatCount(item.included)
			return [
				featureUnit(item.featureId) === "GB"
					? `${amount} GB ${item.featureId}`
					: `${amount} ${featureUnit(item.featureId)}`,
			]
		}).concat(
			Arr.some(plan.items, (item) => isStorageFeature(item.featureId))
				? ["storage for the default retention"]
				: [],
		),
		" · ",
	)

/** Another product's plan states its own terms; Maple's are the same for every Maple plan. */
const offerTerms = (plan: CatalogPlan): string | null =>
	APP.plans.productId === MAPLE_PRODUCT_ID
		? "Everything in Maple. Pay per GB past what's included, and per GB-month stored."
		: (plan.description ?? null)

const CurrentBadge = (h: H, text: string) =>
	Badge(h, { variant: "live", pill: true, size: "xs", mono: true, className: "px-2" }).children(text)

/** A custom-priced customer's own plan, never a catalog offer they do not pay. */
const CustomPlanPlate = (h: H, spend: SpendModel) => {
	const price = spend.basePlan?.price?.amount
	const interval = spend.basePlan?.price?.interval ?? "month"
	const hasUsage = billsUsage(spend)
	const included = Arr.join(
		Arr.map(
			Arr.filter(spend.features, (feature) => feature.included !== null || feature.unlimited === true),
			(feature) =>
				feature.unlimited
					? `unlimited ${Str.toLowerCase(feature.label)}`
					: feature.featureId === "ai_credits"
						? `$${formatCount(Number(feature.included))} AI usage`
						: Str.replace(
								/\s+/g,
								" ",
							)(
								`${formatCount(Number(feature.included))} ${featureUnit(feature.featureId) === "GB" || featureUnit(feature.featureId) === "GB-month" ? featureUnit(feature.featureId) : ""} ${Str.toLowerCase(feature.label)}`,
							),
		),
		" · ",
	)
	const isPriced = price !== undefined && price !== null
	return Panel(h, {
		padded: true,
		tone: "live",
		edge: "live",
		className: "gap-6 lg:flex-row lg:items-start lg:justify-between",
	}).children(
		h.div
			.class("max-w-sm")
			.children(
				HStack(h, { gap: "2" }).children(
					Typography(h, { size: "sm" }).children(spend.planName ?? "Your plan"),
					CurrentBadge(h, "Current plan"),
				),
				HStack(h, { gap: "2", align: "baseline", className: "mt-3" }).children(
					h.span
						.class("text-3xl font-semibold tabular-nums")
						.children(isPriced ? `$${price}` : "Custom"),
					Typography(h, { size: "2xs", tone: "muted" }).children(
						!isPriced ? "negotiated pricing" : hasUsage ? `/${interval} + usage` : `/${interval}`,
					),
				),
				h.p
					.class("mt-3 text-2xs leading-relaxed text-muted-foreground")
					.children(
						hasUsage
							? "A custom plan: your allotments and rates are your own, not the published ones."
							: "A custom plan with hard caps: usage past your allotments is rejected, never billed.",
					),
			),
		h.div
			.class("flex-1 lg:px-6")
			.children(
				Eyebrow(h, {}, ["Included every cycle"]),
				h.p
					.class("mt-2 font-mono text-2xs leading-relaxed text-foreground-soft")
					.children(included.length > 0 ? included : "Allotments are set on your contract."),
			),
		h.p
			.class("w-full shrink-0 text-2xs text-muted-foreground lg:w-44 lg:text-center")
			.children(CURRENT_PLAN_CAPTION),
	)
}

/** `canAdd`: on this plan already, so the add-on can be bought on top of it here. */
const AddOnLine = (h: H, ctx: BillingCtx, addOn: CatalogPlan, canAdd: boolean) => {
	const isActive = addOn.customerEligibility?.status === "active"
	return HStack(h, { gap: "2" })
		.key(addOn.id)
		.children(
			Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
				isActive ? "Add-on active · " : "Add-on available · ",
				addOn.name,
				addOn.price?.amount === undefined || addOn.price.amount === null
					? null
					: ` +$${addOn.price.amount}/${addOn.price.interval ?? "month"}`,
			),
			canAdd &&
				!isActive &&
				Button(
					h,
					{
						variant: "outline",
						size: "xs",
						isLoading: ctx.model.attaching === addOn.id,
					},
					["Add"],
				)
					.attr("aria-label", `Add ${addOn.name}`)
					.on("click", Msg.ClickedSubscribe({ planId: addOn.id })),
		)
}

const OfferPanel = (
	h: H,
	ctx: BillingCtx,
	plan: CatalogPlan,
	addOns: ReadonlyArray<CatalogPlan>,
	/** `isOnNoCardTrial`: on the no-card trial and this is Startup, so subscribing adds the card for $0 today. */
	options: Readonly<{ isCustom: boolean; trialText: string | null; isOnNoCardTrial: boolean }>,
) => {
	const isActive = !options.isCustom && plan.customerEligibility?.status === "active"
	const retention = Option.getOrUndefined(
		Arr.findFirst(
			APP.plans.features ?? getPlanFeatures(Str.toLowerCase(plan.id)),
			(feature) => feature.label === "Data retention",
		),
	)
	return Panel(h, {
		padded: true,
		tone: isActive ? "live" : undefined,
		edge: isActive ? "live" : undefined,
		className: "gap-6 lg:flex-row lg:items-start lg:justify-between",
	}).children(
		h.div
			.class("max-w-sm")
			.children(
				HStack(h, { gap: "2" }).children(
					Typography(h, { size: "sm" }).children(plan.name),
					isActive && CurrentBadge(h, options.trialText ?? "Current plan"),
				),
				HStack(h, { gap: "2", align: "baseline", className: "mt-3" }).children(
					h.span
						.class("text-3xl font-semibold tabular-nums")
						.children("$", String(plan.price?.amount ?? 0)),
					Typography(h, { size: "2xs", tone: "muted" }).children(
						"/",
						plan.price?.interval ?? "month",
						Arr.some(plan.items, (item) => item.price != null) && " + usage",
					),
				),
				h.p.class("mt-3 text-2xs leading-relaxed text-muted-foreground").children(offerTerms(plan)),
			),
		h.div
			.class("flex-1 lg:px-6")
			.children(
				Eyebrow(h, {}, ["Included every cycle"]),
				h.p
					.class("mt-2 font-mono text-2xs leading-relaxed text-foreground-soft")
					.children(
						includedRun(plan),
						retention === undefined ? null : ` · ${Str.toLowerCase(retention.value)} retention`,
					),
				addOns.length > 0 &&
					h.div
						.class("mt-3 space-y-1")
						.children(
							Arr.map(addOns, (addOn) =>
								AddOnLine(h, ctx, addOn, isActive || options.isCustom),
							),
						),
			),
		VStack(h, { gap: "2", className: "w-full shrink-0 lg:w-44" }).children(
			isActive
				? h.p.class("text-2xs text-muted-foreground lg:text-center").children(CURRENT_PLAN_CAPTION)
				: [
						Button(h, { size: "sm", isLoading: ctx.model.attaching === plan.id }, [
							options.isOnNoCardTrial ? "Add card" : "Subscribe",
						]).on("click", Msg.ClickedSubscribe({ planId: plan.id })),
						h.p
							.class("text-center text-2xs text-muted-foreground")
							.children(
								options.isOnNoCardTrial
									? "$0 due today · billed when your trial ends"
									: "Billed monthly · cancel anytime",
							),
					],
		),
	)
}

const OfferSkeleton = (h: H) =>
	h.div.class("space-y-3").children(SkeletonBlock(h, { height: "32" }), SkeletonBlock(h, { height: "16" }))

/** The plan picker behind "Compare plans": one offer, not a tier ladder. */
const PlanOffer = (h: H, ctx: BillingCtx, spend: SpendModel | null, customer: BillingCustomer | null) => {
	const { isTrialing, daysRemaining } = getTrialStatus(customer ?? undefined)
	const trialText = isTrialing && daysRemaining !== null ? `Trial · ${daysRemaining}d left` : null
	const isOnNoCardTrial = getActivePlan(customer)?.planId === TRIAL_PLAN_ID
	const failure = failureOf(ctx.queries.plans)
	if (failure !== null)
		return ErrorState(h, {
			failure,
			title: "Couldn't load pricing plans",
			variant: "row",
			onRetry: Msg.ClickedRetryCustomer(),
		})
	const catalog = valueOf(ctx.queries.plans)
	if (catalog === null) return OfferSkeleton(h)
	const plans = plansOfProduct(catalog, APP.plans.productId)
	const offers = Arr.filter(plans, (plan) => plan.addOn !== true && plan.autoEnable !== true)
	const addOns = Arr.filter(plans, (plan) => plan.addOn === true)
	const isCustom = spend?.isCustomPlan === true && spend.planName !== null
	return h.div.class("space-y-3").children(
		isCustom && spend !== null && CustomPlanPlate(h, spend),
		...Arr.map(offers, (plan) =>
			// Only a Startup attach carries the trial's days; any other plan bills on subscribe.
			OfferPanel(h, ctx, plan, addOns, {
				isCustom,
				trialText,
				isOnNoCardTrial: isOnNoCardTrial && plan.id === STARTUP_PLAN_ID,
			}),
		),
		ComplianceLine(h),
	)
}

const CompareDialog = (h: H, ctx: BillingCtx, spend: SpendModel | null, customer: BillingCustomer | null) =>
	Dialog(h, {
		key: COMPARE_ID,
		props: { id: COMPARE_ID, kind: "dialog", open: ctx.model.isCompareOpen, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedCompare() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "max-w-4xl", hasDescription: true })?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", COMPARE_ID).children("Compare plans"),
					DialogDescription(h, "dialog", COMPARE_ID).children(
						"Plans and add-ons you can switch to.",
					),
				),
				DialogPanel(h, "dialog", COMPARE_ID).children(PlanOffer(h, ctx, spend, customer)),
			) ?? h.text(""),
	})

/** The current plan as one row, the picker one click away, Enterprise as one muted line. */
export const PlanSection = (
	h: H,
	ctx: BillingCtx,
	options: Readonly<{
		spend: SpendModel | null
		customer: BillingCustomer | null
		isLegacy: boolean
		canManage: boolean
	}>,
) => {
	const catalog = valueOf(ctx.queries.plans)
	const visiblePlans =
		failureOf(ctx.queries.plans) !== null
			? []
			: catalog === null
				? null
				: plansOfProduct(catalog, APP.plans.productId)
	return SettingsSection(
		h,
		{
			id: "settings-billing-plan",
			title: "Plan",
			description: ["What you pay for every cycle before usage: your plan and its add-ons."],
			framed: false,
			...(options.canManage && {
				actions: Button(h, { variant: "link", size: "sm" }, [
					"Compare plans",
					Icon(h, "ArrowRightIcon", { className: "size-3.5" }).attr("aria-hidden", "true"),
				]).on("click", Msg.ClickedCompare()),
			}),
		},
		[
			options.spend === null || visiblePlans === null
				? Skeleton(h, { className: "h-12 w-full rounded-md" })
				: PlanRow(h, options.spend, visiblePlans, options.canManage),
			...(options.isLegacy
				? [
						h.p
							.class(typographyClass({ size: "xs", tone: "muted", className: "px-1" }))
							.children(
								"You're on a legacy plan that's no longer offered. Compare plans for current pricing and features.",
							),
					]
				: []),
			...(APP.plans.hasEnterprise
				? [
						h.p.class(typographyClass({ size: "xs", tone: "muted", className: "px-1" })).children(
							"Enterprise adds higher volume, custom retention and priority support, from $2,000.",
							" ",
							TextLink(h, {
								href: ENTERPRISE_CALL_URL,
								tone: "foreground",
								weight: "medium",
								className: "inline whitespace-nowrap underline underline-offset-4",
							})
								.attrs({ rel: "noopener noreferrer", target: "_blank" })
								.children("Talk to the founder"),
						),
					]
				: []),
			...(options.canManage ? [CompareDialog(h, ctx, options.spend, options.customer)] : []),
		],
	)
}
