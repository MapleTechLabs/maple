import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import type { BillingCustomer } from "@maple/domain/http"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { getBrowserTimeZone } from "@maple/ui/lib/timezone"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, Option, String as Str } from "effect"
import {
	getActivePlan,
	getLapsedPlan,
	getNoCardTrial,
	getPastDueSubscription,
	getQuotaStatus,
	getTrialNotice,
	hasEndedNoCardTrial,
	hasLapsedPlan,
	type TrialNotice,
} from "../kit/billing/plan-gating"
import { denialReason } from "../kit/session-grants"
import { AppRoute, hrefOf } from "../route"

// The Clerk-mode billing banners above the page body (Effect UI), as `shell/billing-banners`:
// subscription or trial ended, payment failed, and the usage quota or the no-card trial's caps.
// A view over the customer; the parent owns the dismissal and the portal request.

export interface BillingBannersInputs<M> {
	/** `null` until the customer is known: no banner. */
	readonly customer: BillingCustomer | null
	readonly isQuotaApproachingDismissed: boolean
	/** This org's "your data is flowing" ask was dismissed, for good. */
	readonly isTrialOfferDismissed: boolean
	/**
	 * The viewer may add the card (`billing:manage`): only they get the ask that is not a warning,
	 * and the others see the action locked with who can do it.
	 */
	readonly canManageBilling: boolean
	readonly nowMs: number
	readonly onDismissQuota: M
	readonly onDismissTrialOffer: M
	readonly onUpdatePaymentMethod: M
}

type Banners<M> = ReadonlyArray<View.Content<M>>

const BILLING_HREF = hrefOf(AppRoute.Settings({ search: { tab: "billing" } }))
const SELECT_PLAN_HREF = hrefOf(AppRoute.SelectPlan({ search: {} }))

const banner = <M>(
	h: Html.H<M>,
	variant: "crit" | "warn" | "default",
	children: ReadonlyArray<View.Content<M>>,
) =>
	h.div
		.class("px-4 pt-3")
		.children(
			Alert(h, { variant }).children(
				Icon(h, variant === "default" ? "CircleCheckIcon" : "CircleWarningIcon", { size: 16 }),
				...children,
			),
		)

const dismiss = <M>(h: Html.H<M>, message: M) =>
	IconButton(h, { label: "Dismiss" }, [Icon(h, "XmarkIcon")]).on("click", message)

/** `action` for who may manage billing, else its label locked with the reason. */
const managed = <M>(
	h: Html.H<M>,
	canManageBilling: boolean,
	label: string,
	action: (label: string) => View.Content<M>,
): View.Content<M> =>
	canManageBilling
		? action(label)
		: LockedControl(
				h,
				denialReason("billing:manage"),
				Button(h, { size: "sm", isDisabled: true }, [label]),
			)

const subscriptionEnded = <M>(
	h: Html.H<M>,
	customer: BillingCustomer,
	canManageBilling: boolean,
): Banners<M> => {
	if (!hasLapsedPlan(customer)) return []
	const lapsed = getLapsedPlan(customer)
	const isTrial = hasEndedNoCardTrial(customer)
	const planName = lapsed?.plan?.name ?? lapsed?.planId
	return [
		banner(h, "crit", [
			AlertTitle(h).children(isTrial ? "Your free trial has ended" : "Subscription ended"),
			AlertDescription(h).children(
				isTrial
					? "Your data is still here, but new telemetry is being rejected. Subscribe to keep ingesting."
					: `${planName ? `Your ${planName} plan has ended.` : "Your plan has ended."} Your existing data is still here, but new telemetry is being rejected until you pick a plan.`,
			),
			AlertAction(h).children(
				managed(h, canManageBilling, isTrial ? "Subscribe" : "Choose a plan", (label) =>
					LinkButton(h, { size: "sm", href: SELECT_PLAN_HREF }, [label]),
				),
			),
		]),
	]
}

const signalList = (featureIds: ReadonlyArray<string>): string =>
	Option.match(Arr.last(featureIds), {
		onNone: () => "",
		onSome: (last) =>
			featureIds.length === 1 ? last : `${Arr.join(Arr.dropRight(featureIds, 1), ", ")} and ${last}`,
	})

const trialCopy = (notice: TrialNotice, endsOn: string) => {
	const noCharge = ` You won't be charged before ${endsOn}.`
	if (notice._tag === "Capped")
		return {
			title: `${Str.capitalize(signalList(notice.featureIds))} ingest is paused`,
			body: `You've used the trial's ${TRIAL_SIGNAL_GB} GB of ${signalList(notice.featureIds)}. Add a card to resume and lift every cap.${noCharge}`,
		}
	if (notice._tag === "Ending")
		return {
			title:
				notice.trial.daysRemaining <= 1
					? "Your free trial ends within a day"
					: `Your free trial ends in ${notice.trial.daysRemaining} days`,
			body: `Add a card to keep ingesting after ${endsOn}. Nothing is charged before then.`,
		}
	if (notice._tag === "Flowing")
		return {
			title: "Your data is flowing",
			body: `Add a card to keep going after ${endsOn}, lift the ${TRIAL_SIGNAL_GB} GB caps and turn on Maple AI. Nothing is charged before then.`,
		}
	return {
		title: `You're nearing the trial's ${TRIAL_SIGNAL_GB} GB of ${signalList(notice.featureIds)}`,
		body: `Ingest for a signal pauses at its cap. Add a card to lift the caps.${noCharge}`,
	}
}

const TRIAL_TONE = {
	Capped: "crit",
	Ending: "warn",
	Approaching: "warn",
	Flowing: "default",
} as const satisfies Record<TrialNotice["_tag"], "crit" | "warn" | "default">

const trialBanner = <M>(h: Html.H<M>, notice: TrialNotice, inputs: BillingBannersInputs<M>): Banners<M> => {
	if (notice._tag === "Approaching" && inputs.isQuotaApproachingDismissed) return []
	if (notice._tag === "Flowing" && (inputs.isTrialOfferDismissed || !inputs.canManageBilling)) return []
	const endsOn = formatDateInTimezone(notice.trial.endsAt, {
		timeZone: getBrowserTimeZone(),
		withYear: false,
	})
	const copy = trialCopy(notice, endsOn)
	return [
		banner(h, TRIAL_TONE[notice._tag], [
			AlertTitle(h).children(copy.title),
			AlertDescription(h).children(copy.body),
			AlertAction(h, hstackClass({ gap: "2" })).children(
				managed(h, inputs.canManageBilling, "Add card", (label) =>
					LinkButton(
						h,
						{
							size: "sm",
							variant: notice._tag === "Flowing" ? "outline" : "default",
							href: BILLING_HREF,
						},
						[label],
					),
				),
				notice._tag === "Approaching" && dismiss(h, inputs.onDismissQuota),
				notice._tag === "Flowing" && dismiss(h, inputs.onDismissTrialOffer),
			),
		]),
	]
}

const paymentFailed = <M>(
	h: Html.H<M>,
	customer: BillingCustomer,
	inputs: BillingBannersInputs<M>,
): Banners<M> =>
	getPastDueSubscription(customer) === null
		? []
		: [
				banner(h, "crit", [
					AlertTitle(h).children("Payment failed"),
					AlertDescription(h).children(
						"We couldn't process your most recent payment. Update your payment method to keep your data flowing.",
					),
					AlertAction(h).children(
						managed(h, inputs.canManageBilling, "Update payment method", (label) =>
							Button(h, { size: "sm" }, [label]).on("click", inputs.onUpdatePaymentMethod),
						),
					),
				]),
			]

const quota = <M>(h: Html.H<M>, customer: BillingCustomer, inputs: BillingBannersInputs<M>): Banners<M> => {
	const status = getQuotaStatus(customer)
	if (status === "ok" || (status === "approaching" && inputs.isQuotaApproachingDismissed)) return []
	const planName = getActivePlan(customer)?.plan?.name ?? "plan"
	const isOver = status === "over"
	return [
		banner(h, isOver ? "crit" : "warn", [
			AlertTitle(h).children(
				isOver
					? `You've reached your ${planName} usage limit`
					: `You're nearing your ${planName} usage limit`,
			),
			AlertDescription(h).children(
				isOver
					? "You've used all the logs, traces, or metrics included in your plan this period. Upgrade for more headroom."
					: "You're approaching the usage included in your plan. Upgrade for more headroom before you reach the limit.",
			),
			AlertAction(h, hstackClass({ gap: "2" })).children(
				isOver
					? managed(h, inputs.canManageBilling, "Upgrade plan", (label) =>
							LinkButton(h, { size: "sm", href: BILLING_HREF }, [label]),
						)
					: LinkButton(h, { size: "sm", variant: "outline", href: BILLING_HREF }, ["View usage"]),
				!isOver && dismiss(h, inputs.onDismissQuota),
			),
		]),
	]
}

/** The banners in order; nothing before the customer is known. The trial's caps replace the quota's. */
export const BillingBanners = <M>(h: Html.H<M>, inputs: BillingBannersInputs<M>): Banners<M> => {
	const customer = inputs.customer
	if (customer === null) return []
	const notice = getTrialNotice(customer, inputs.nowMs)
	return [
		...subscriptionEnded(h, customer, inputs.canManageBilling),
		...paymentFailed(h, customer, inputs),
		...(getNoCardTrial(customer, inputs.nowMs) !== null
			? notice === null
				? []
				: trialBanner(h, notice, inputs)
			: quota(h, customer, inputs)),
	]
}
