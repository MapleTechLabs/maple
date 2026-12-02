// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Billing, spend-first: this cycle, its usage and caps, the plan, invoices and details. */
import type { Html } from "@effect/ui/html"
import { STARTUP_PLAN_ID, TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel } from "@maple/views/kit/Panel"
import { Spinner } from "@maple/views/kit/Spinner"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option } from "effect"
import {
	getLegacyPlanInfo,
	getNoCardTrial,
	getTrialStatus,
	type NoCardTrial,
} from "../../../../page/kit/billing/plan-gating"
import {
	billsStorage,
	maximumInvoiceCents,
	uncappedFeatures,
} from "../../../../page/settings/billing/controls"
import { AdminOnlyNotice } from "../../../kit/AccountSkeleton"
import { GatedControl } from "../../../kit/GatedControl"
import { SectionHeading } from "../../../kit/SectionHeading"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import {
	type BillingCtx,
	BillingTabMessage as Msg,
	canManage,
	failureOf,
	isPending,
	spendOf,
	USAGE_HEADING_ID,
	valueOf,
} from "./model"
import { AccountDialogs, BilledOrgsSection, LinkSection, MemberSection } from "./view-account"
import { CyclePanel, CyclePanelSkeleton } from "./view-cycle"
import { PlanSection } from "./view-plan"
import { DetailsSection, InvoicesSection, UnpaidInvoicesNotice } from "./view-records"
import { UsageTable, UsageTableSkeleton } from "./view-usage"

type H = Html.H<Msg>

/** The customer, usage or plans failed: every spend view derives from all three, so none can resolve. */
const accountFailureOf = (ctx: BillingCtx): LoadFailure | null =>
	failureOf(ctx.queries.customer) ?? failureOf(ctx.queries.usage) ?? failureOf(ctx.queries.plans)

/** What the card buys once the trial ends, from the catalog: "Startup is $39/month plus usage." */
const afterTrial = (ctx: BillingCtx): string =>
	Option.match(
		Arr.findFirst(valueOf(ctx.queries.plans) ?? [], (plan) => plan.id === STARTUP_PLAN_ID),
		{
			onNone: () => "",
			onSome: (plan) =>
				plan.price?.amount == null
					? ""
					: ` After that, ${plan.name} is $${plan.price.amount}/${plan.price.interval ?? "month"} plus usage.`,
		},
	)

/**
 * The no-card trial: when it ends, its caps, and "Add card", which buys Startup through Stripe with
 * the trial's days left (the server sets them), so nothing is charged before the trial ends.
 */
const TrialPanel = (h: H, ctx: BillingCtx, trial: NoCardTrial) => {
	const endsOn = formatDateInTimezone(trial.endsAt, { timeZone: ctx.props.timeZone, withYear: false })
	return Panel(h, {
		padded: true,
		className: "gap-4 sm:flex-row sm:items-center sm:justify-between",
	}).children(
		VStack(h, { gap: "1.5", className: "max-w-xl" }).children(
			SectionHeading(h, {
				title: "Free trial",
				as: "h3",
				badge: Badge(h, { variant: "secondary", size: "xs", className: "tabular-nums" }).children(
					trial.daysRemaining <= 1 ? "Last day" : `${trial.daysRemaining} days left`,
				),
			}),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
				`Logs, traces and metrics each include ${TRIAL_SIGNAL_GB} GB until ${endsOn}; ingest for a signal pauses at its cap. Add a card to lift the caps now. You won't be charged before ${endsOn}.${afterTrial(ctx)}`,
			),
		),
		VStack(h, { gap: "1.5", className: "shrink-0 sm:w-44" }).children(
			GatedControl(h, ctx.props, "billing:manage", (isDisabled) => {
				const button = Button(
					h,
					{ size: "sm", isDisabled, isLoading: ctx.model.attaching === STARTUP_PLAN_ID },
					["Add card"],
				)
				return isDisabled
					? button
					: button.on("click", Msg.ClickedSubscribe({ planId: STARTUP_PLAN_ID }))
			}),
			Typography(h, { size: "2xs", tone: "muted", as: "p", className: "text-center" }).children(
				"$0 due today",
			),
		),
	)
}

/** The checkout return above the tab: still confirming (as a row), or timed out. */
const CheckoutReturnPanel = (h: H, ctx: BillingCtx) => {
	switch (ctx.model.checkoutReturn) {
		case "Idle":
			return []
		case "Confirming":
			return [
				Panel(h, { className: "flex-row items-center gap-3 px-4 py-3" })
					.attrs({ role: "status", "aria-live": "polite" })
					.children(
						Spinner(h, "size-4 shrink-0"),
						Typography(h, { size: "sm", as: "p" }).children(
							"Confirming your subscription.",
							" ",
							Typography(h, { tone: "muted" }).children(
								"This usually takes a few seconds; there's nothing else to click.",
							),
						),
					),
			]
		case "TimedOut":
			return [
				Panel(h, {
					tone: "muted",
					className: typographyClass({ size: "sm", tone: "muted", className: "px-4 py-3" }),
				})
					.attr("role", "status")
					.children(
						"We haven't heard back from Stripe yet. If you completed checkout, your plan will appear here shortly; there's no need to subscribe again. If you left checkout, ",
						"use Compare plans under Plan",
						".",
					),
			]
	}
}

const AccountError = (h: H, failure: LoadFailure, onRetry: Msg) =>
	ErrorState(h, { variant: "row", failure, title: "Couldn't load your billing account", onRetry })

export const billingTabView = (h: H, ctx: BillingCtx) => {
	const { model, props, queries } = ctx
	const notice = AdminOnlyNotice(h, {
		isKnownMember: props.isKnownMember && !canManage(props),
		permission: "billing:manage",
		adminName: null,
	})
	const accountFailure = failureOf(queries.account)
	if (accountFailure !== null)
		return SettingsSections(h, [AccountError(h, accountFailure, Msg.ClickedRetryAccount())])
	const account = valueOf(queries.account)
	// Until the account says who pays, nothing renders a control a member org would be refused.
	if (account === null) return SettingsSections(h, [CyclePanelSkeleton(h)])
	// A member org's plan, caps and invoices are its billing org's: only who pays shows here.
	if (account.role === "member")
		return SettingsSections(h, [MemberSection(h, ctx, account), ...AccountDialogs(h, ctx, account)])
	// Every spend view derives from the customer; details and invoices load on their own.
	const failure = accountFailureOf(ctx)
	if (failure !== null)
		return SettingsSections<Msg, unknown>(h, [
			...notice,
			AccountError(h, failure, Msg.ClickedRetryCustomer()),
			DetailsSection(h, ctx),
			InvoicesSection(h, ctx),
			...AccountDialogs(h, ctx, account),
		])
	const customer = valueOf(queries.customer)
	const plans = valueOf(queries.plans) ?? undefined
	const isLoading = customer === null || isPending(queries.usage) || isPending(queries.plans)
	const spend = spendOf(queries, customer, props.nowMs)
	const trial = getTrialStatus(customer ?? undefined)
	const { isLegacy } = getLegacyPlanInfo(customer ?? undefined, plans)
	const uncapped = spend === null ? [] : uncappedFeatures(spend, customer ?? undefined)
	const noCardTrial = getNoCardTrial(customer, props.nowMs)
	// The details dialog is a child component, so the stack holds its services' requirements too.
	return SettingsSections<Msg, unknown>(h, [
		...CheckoutReturnPanel(h, ctx),
		...(noCardTrial === null || model.checkoutReturn !== "Idle" ? [] : [TrialPanel(h, ctx, noCardTrial)]),
		...UnpaidInvoicesNotice(h, ctx),
		...notice,
		SettingsSection(
			h,
			{
				id: "settings-billing-cycle",
				title: "This cycle",
				description: ["Estimated spend for the current billing period."],
				framed: false,
				actions: GatedControl(h, props, "billing:manage", (isDisabled) => {
					const button = Button(h, { variant: "outline", size: "sm", isDisabled }, [
						"Manage billing",
					])
					return isDisabled ? button : button.on("click", Msg.ClickedManageBilling())
				}),
			},
			[
				isLoading || spend === null
					? CyclePanelSkeleton(h)
					: CyclePanel(h, ctx, {
							spend,
							trial,
							isLegacy,
							maximumInvoiceCents: maximumInvoiceCents(spend, customer ?? undefined),
							uncappedCount: uncapped.length,
							billsStorage: billsStorage(spend),
							timeZone: props.timeZone,
						}),
			],
		),
		h.div.class("scroll-mt-6").children(
			SettingsSection(
				h,
				{
					id: USAGE_HEADING_ID,
					title: "Usage",
					description: [
						"Included usage resets each cycle. A cap limits paid overage for one feature; once it is reached, new data for that feature is rejected (for AI credits, AI features pause) until the cycle resets or the cap is raised.",
					],
					framed: false,
				},
				[
					isLoading || spend === null || customer === null
						? UsageTableSkeleton(h)
						: UsageTable(h, ctx, spend, customer),
				],
			),
		),
		PlanSection(h, ctx, {
			spend: isLoading ? null : spend,
			customer,
			isLegacy,
			canManage: canManage(props),
		}),
		...(account.role === "billing_org" && account.members.length > 0
			? [BilledOrgsSection(h, ctx, account)]
			: []),
		InvoicesSection(h, ctx),
		DetailsSection(h, ctx),
		...(account.role === "standalone" ? LinkSection(h, ctx) : []),
		...AccountDialogs(h, ctx, account),
	])
}
