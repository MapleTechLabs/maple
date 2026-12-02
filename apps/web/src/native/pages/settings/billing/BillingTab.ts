// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Billing tab: this cycle's spend, usage and caps, the plan, invoices, details and who pays. */
import { Component, Subscription } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { Array as Arr, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { hasPaidPlan } from "../../../../page/kit/billing/plan-gating"
import { parseCapInput, spendLimitFor, uncappedFeatures } from "../../../../page/settings/billing/controls"
import { RefreshCustomer, ShowToast } from "../../../app-requests"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadAiCreditUsage } from "../../../queries/ai-credits"
import {
	ListBillingInvoices,
	ListBillingOrgChoices,
	ListBillingPlans,
	ReadBillingAccount,
	ReadBillingAccountUsage,
	ReadBillingProfile,
	ReadBillingRuleStats,
	ReadBillingUsage,
	ReadDailySpend,
} from "../../../queries/settings-billing"
import { ReadSettingsCustomer } from "../../../queries/settings-session"
import {
	AttachBillingPlan,
	type BillingRead,
	LinkBillingOrg,
	OpenBillingPortal,
	RedirectToBilling,
	RefreshBilling,
	SaveBillingCap,
	ScrollToBillingUsage,
	TrackBillingProduct,
	UnlinkBillingOrg,
	WaitCheckoutPoll,
	WaitCheckoutTimeout,
} from "./commands"
import { detailsDialogLayers } from "./DetailsDialog"
import {
	BILLING_TAB_ENTRY,
	type BillingQueries,
	BillingTabEvents,
	BillingTabMessage,
	BillingTabModel,
	BillingTabProps,
	gatedReadsOf,
	isPending,
	linkTargetOf,
	SpendFeatureId,
	spendOf,
	valueOf,
} from "./model"
import { SPEND_THEME_TOKENS } from "./view-cycle"
import { billingTabView } from "./view"
import { BillingCapInput } from "./view-usage"

const orgArgs = ({ props }: { readonly props: BillingTabProps }) => ({ orgId: props.orgId })

/** A read the account gates: asked for only once the account allows it. */
const gated = (
	$: { readonly props: BillingTabProps; readonly queries: { readonly account: BillingQueries["account"] } },
	read: keyof ReturnType<typeof gatedReadsOf>,
) =>
	gatedReadsOf(AsyncResult.isSuccess($.queries.account) ? $.queries.account.value : null, $.props)[read]
		? { orgId: $.props.orgId }
		: undefined

export const BillingTabDef = Html.component({
	name: "BillingTab",
	props: BillingTabProps,
	model: BillingTabModel,
	message: BillingTabMessage,
	events: BillingTabEvents,
	queries: {
		customer: { query: ReadSettingsCustomer, args: orgArgs },
		plans: { query: ListBillingPlans, args: orgArgs },
		usage: { query: ReadBillingUsage, args: orgArgs },
		daily: { query: ReadDailySpend, args: orgArgs },
		aiUsage: { query: ReadAiCreditUsage, args: orgArgs },
		account: { query: ReadBillingAccount, args: orgArgs },
		// Invoices and details wait for the account: a member org's billing lives on its billing org.
		invoices: { query: ListBillingInvoices, args: ($) => gated($, "records") },
		profile: { query: ReadBillingProfile, args: ($) => gated($, "records") },
		accountUsage: { query: ReadBillingAccountUsage, args: ($) => gated($, "accountUsage") },
		orgChoices: { query: ListBillingOrgChoices, args: ($) => gated($, "orgChoices") },
		// The cycle is known once the customer and the clock are: then the rule stats are read.
		ruleStats: {
			query: ReadBillingRuleStats,
			args: ({ props, queries }) => {
				if (props.nowMs <= 0 || !AsyncResult.isSuccess(queries.account)) return undefined
				if (queries.account.value.role === "member") return undefined
				const spend = spendOf(queries, valueOf(queries.customer), props.nowMs)
				return spend === null ? undefined : { orgId: props.orgId, startMs: spend.cycle.startMs }
			},
		},
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: SPEND_THEME_TOKENS }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
	},
})

type Impl = Parameters<typeof BillingTabDef.make>[0]
type Update = Impl["update"]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

/** A stale customer is the app's too: the root re-reads it and shows the step's toast, if any. */
const refreshCustomer = (
	toastOf?: Readonly<{ type: "success" | "error"; title: string; description?: string }>,
) =>
	RefreshCustomer.make(
		toastOf === undefined
			? {}
			: { toast: { type: toastOf.type, title: toastOf.title, description: toastOf.description ?? "" } },
	)

const refresh = (reads: ReadonlyArray<BillingRead>) => RefreshBilling.make({ reads })

const queriesOf = ($: { readonly queries: BillingQueries }) => $.queries

const update: Update = {
	// The account error also stands in for failed usage or plans reads, so Retry reloads those too.
	ClickedRetryCustomer: ($) =>
		$.run(
			refresh([
				"customer",
				...(AsyncResult.isFailure($.queries.usage) ? (["usage"] as const) : []),
				...(AsyncResult.isFailure($.queries.plans) ? (["plans"] as const) : []),
			]),
			refreshCustomer(),
		),
	ClickedRetryDaily: ($) => $.run(refresh(["daily"])),
	ClickedRetryInvoices: ($) => $.run(refresh(["invoices"])),
	ClickedRetryProfile: ($) => $.run(refresh(["profile"])),
	ClickedRetryAccount: ($) => $.run(refresh(["account"])),
	ClickedRetryAccountUsage: ($) => $.run(refresh(["accountUsage"])),
	ClickedManageBilling: ($) =>
		$.model.isOpeningPortal
			? $.model
			: $.evolve({ isOpeningPortal: true }).run(OpenBillingPortal.make({})),
	// The portal changes the customer, its eligibility and its invoices: read them again, then leave.
	OpenedPortal: ($, { url }) =>
		$.evolve({ isOpeningPortal: false }).run(
			refresh(["plans", "invoices", "daily", "aiUsage", "customer"]),
			refreshCustomer(),
			RedirectToBilling.make({ url }),
		),
	FailedPortal: ($, { error }) => $.evolve({ isOpeningPortal: false }).run(toast("error", error)),
	ClickedSetCaps: ($) => {
		if ($.model.isSavingCap) return $.model
		const customer = valueOf($.queries.customer)
		const spend = spendOf($.queries, customer, $.props.nowMs)
		const first = spend === null ? undefined : uncappedFeatures(spend, customer ?? undefined)[0]
		const featureId =
			first === undefined ? Option.none() : Schema.decodeUnknownOption(SpendFeatureId)(first.featureId)
		return Option.match(featureId, {
			onNone: () => $.evolve({ editingCap: null }).run(ScrollToBillingUsage.make({})),
			onSome: (id) =>
				$.evolve(openCap($, id)).run(
					ScrollToBillingUsage.make({}),
					HtmlCommand.focus(BillingCapInput, () => Component.noop),
				),
		})
	},
	ClickedEditCap: ($, { featureId }) =>
		$.evolve(openCap($, featureId)).run(HtmlCommand.focus(BillingCapInput, () => Component.noop)),
	ChangedCap: ($, { value }) => $.evolve({ capDraft: value }),
	PressedCapKey: ($, { key }) =>
		key === "Enter"
			? saveCap($)
			: // Cancel is disabled mid-save, so Escape must not close the editor either.
				key === "Escape" && !$.model.isSavingCap
				? $.evolve({ editingCap: null })
				: $.model,
	ClickedCancelCap: ($) => $.evolve({ editingCap: null }),
	ClickedSaveCap: ($) => saveCap($),
	SavedCap: ($, { featureId, label }) =>
		$.evolve({
			isSavingCap: false,
			editingCap: $.model.editingCap === featureId ? null : $.model.editingCap,
		}).run(
			refresh(["customer", "daily"]),
			refreshCustomer({ type: "success", title: `${label} cap saved` }),
		),
	FailedSaveCap: ($, { error }) =>
		$.evolve({ isSavingCap: false }).run(toast("error", "Couldn't save the overage cap", error)),
	ToggledBreakdown: ($) => $.evolve({ isBreakdownOpen: !$.model.isBreakdownOpen }),
	ClickedCompare: ($) => $.evolve({ isCompareOpen: true }),
	ClosedCompare: ($) => $.evolve({ isCompareOpen: false }),
	ClickedSubscribe: ($, { planId }) =>
		$.model.attaching !== null
			? $.model
			: $.evolve({ attaching: planId }).run(AttachBillingPlan.make({ planId })),
	AttachedPlan: ($, { planId, paymentUrl }) =>
		// Keep the button busy through the redirect: a second click is a 409 from Autumn.
		paymentUrl !== null
			? $.run(
					TrackBillingProduct.make({ event: "plan_checkout_started", props: { plan_id: planId } }),
					RedirectToBilling.make({ url: paymentUrl }),
				)
			: $.evolve({ attaching: null }).run(
					refresh(["plans", "invoices", "daily", "aiUsage", "customer"]),
					refreshCustomer({ type: "success", title: "Plan updated" }),
				),
	FailedAttach: ($, { error }) =>
		$.evolve({ attaching: null }).run(toast("error", "Couldn't update your plan", error)),
	// A poll re-reads only this tab's customer; the app's waits for the confirmed plan.
	ElapsedPoll: ($) =>
		$.model.checkoutReturn === "Confirming"
			? $.run(refresh(["customer"]), WaitCheckoutPoll.make({}))
			: $.model,
	ElapsedTimeout: ($) =>
		$.model.checkoutReturn === "Confirming"
			? $.evolve({ checkoutReturn: "TimedOut" })
					.emit(BillingTabEvents.SettledCheckout({ isConfirmed: false }))
					.run(
						TrackBillingProduct.make({
							event: "plan_checkout_returned",
							props: { confirmed: false },
						}),
					)
			: $.model,
	ConfirmedCheckout: ($) =>
		$.model.checkoutReturn === "Confirming"
			? $.evolve({ checkoutReturn: "Idle" })
					.emit(BillingTabEvents.SettledCheckout({ isConfirmed: true }))
					.run(
						TrackBillingProduct.make({
							event: "plan_checkout_returned",
							props: { confirmed: true },
						}),
					)
			: $.model,
	ClickedEditDetails: ($) =>
		valueOf($.queries.profile) === null
			? $.model
			: $.evolve({ isDetailsOpen: true, detailsKey: $.model.detailsKey + 1 }),
	ClosedDetails: ($) => $.evolve({ isDetailsOpen: false }),
	GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message).model }),
	ChangedLinkOrg: ($, { value }) => {
		const choice = Arr.findFirst(valueOf($.queries.orgChoices) ?? [], (org) => org.orgId === value)
		return $.evolve({
			linkOrgId: Option.getOrNull(Option.map(choice, (org) => org.orgId)),
			linkRejection: null,
		})
	},
	ClickedLink: ($) =>
		linkTargetOf($.model, $.queries) === null || $.model.isLinking
			? $.model
			: $.evolve({ linkRejection: null, isLinkOpen: true }),
	ClosedLink: ($) => ($.model.isLinking ? $.model : $.evolve({ isLinkOpen: false })),
	ClickedConfirmLink: ($) => {
		const target = linkTargetOf($.model, $.queries)
		return target === null || $.model.isLinking
			? $.model
			: $.evolve({ isLinking: true }).run(
					LinkBillingOrg.make({ billingOrgId: target.orgId, orgName: target.name }),
				)
	},
	LinkedOrg: ($, { orgName }) =>
		$.evolve({ isLinking: false, isLinkOpen: false, linkOrgId: null }).run(
			refreshCustomer({ type: "success", title: `Now billed through ${orgName}` }),
		),
	// A refusal keeps the server's sentence for the person who asked; anything else is a plain failure.
	FailedLink: ($, { rejection, error }) =>
		rejection === null
			? $.evolve({ isLinking: false, isLinkOpen: false }).run(
					toast("error", "Couldn't change how this org is billed", error),
				)
			: $.evolve({ isLinking: false, isLinkOpen: false, linkRejection: rejection }),
	ClickedUnlink: ($, { orgId }) =>
		$.model.isUnlinking ? $.model : $.evolve({ unlinkOrgId: orgId, isUnlinkOpen: true }),
	ClosedUnlink: ($) => ($.model.isUnlinking ? $.model : $.evolve({ isUnlinkOpen: false })),
	ClickedConfirmUnlink: ($) => {
		const account = valueOf($.queries.account)
		const orgId = $.model.unlinkOrgId
		if (account === null || orgId === null || $.model.isUnlinking) return $.model
		// A member leaves its billing org by unlinking itself, never the org that pays.
		const isSelf = account.role === "member"
		return $.evolve({ isUnlinking: true }).run(
			UnlinkBillingOrg.make({ orgId: isSelf ? account.orgId : orgId, isSelf }),
		)
	},
	Unlinked: ($, { isSelf }) => {
		const closed = $.evolve({ isUnlinking: false, isUnlinkOpen: false, unlinkOrgId: null })
		const title = isSelf ? "This org now has its own billing" : "Organization removed from billing"
		// Only this org's own payer changes when it leaves; a removed member's is not ours.
		return isSelf
			? closed.run(refreshCustomer({ type: "success", title }))
			: closed.run(toast("success", title))
	},
	FailedUnlink: ($, { error }) =>
		$.evolve({ isUnlinking: false, isUnlinkOpen: false, unlinkOrgId: null }).run(
			toast("error", "Couldn't stop the billing link", error),
		),
}

type Step = Parameters<Extract<Update, { readonly ClickedSaveCap: unknown }>["ClickedSaveCap"]>[0]

/** The cap editor's draft starts from the cap on file. */
const openCap = ($: Step, featureId: SpendFeatureId) => {
	const existing = spendLimitFor(valueOf($.queries.customer) ?? undefined, featureId)?.overageLimit
	return { editingCap: featureId, capDraft: existing === undefined ? "" : String(existing) }
}

const saveCap = ($: Step) => {
	const featureId = $.model.editingCap
	const parsed = parseCapInput($.model.capDraft)
	if (featureId === null || !parsed.valid || $.model.isSavingCap) return $.model
	const label =
		Option.getOrUndefined(
			Arr.findFirst(
				spendOf(queriesOf($), valueOf($.queries.customer), $.props.nowMs)?.features ?? [],
				(feature) => feature.featureId === featureId,
			),
		)?.label ?? ""
	return $.evolve({ isSavingCap: true }).run(
		SaveBillingCap.make({ featureId, label, overageLimit: parsed.cap }),
	)
}

/** Back from Stripe (`?checkout=complete`), the tab waits on the Autumn sync. */
const initWith =
	(seed: Partial<BillingTabModel>): Impl["init"] =>
	($) =>
		$.props.isReturning
			? $.set({ ...BILLING_TAB_ENTRY, checkoutReturn: "Confirming", ...seed }).run(
					WaitCheckoutPoll.make({}),
					WaitCheckoutTimeout.make({}),
				)
			: $.set({ ...BILLING_TAB_ENTRY, ...seed })

const subscriptions: Impl["subscriptions"] = ($) => {
	const customer = valueOf($.queries.customer)
	// The customer now carries a paid plan (the trial is not one): the wait is over.
	const isConfirmed =
		$.model.checkoutReturn === "Confirming" &&
		customer !== null &&
		!isPending($.queries.customer) &&
		hasPaidPlan(customer)
	return [
		isConfirmed &&
			Subscription.make("checkout-confirmed", true, () =>
				Stream.make(BillingTabMessage.ConfirmedCheckout()),
			),
	]
}

const view: Impl["view"] = (h, model) => billingTabView(h, { model, props: h.props, queries: h.queries })

export const BillingTab = BillingTabDef.make({ init: initWith({}), update, subscriptions, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededBillingTab = (seed: Partial<BillingTabModel>) =>
	BillingTabDef.make({ init: initWith(seed), update, subscriptions, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const billingTabLayers = [
	ListBillingPlans.layer,
	ReadBillingUsage.layer,
	ReadDailySpend.layer,
	ReadAiCreditUsage.layer,
	ReadBillingAccount.layer,
	ListBillingInvoices.layer,
	ReadBillingProfile.layer,
	ReadBillingAccountUsage.layer,
	ListBillingOrgChoices.layer,
	ReadBillingRuleStats.layer,
	ReadThemeColors.layer,
	LoadChartRuntime.layer,
	RefreshBilling.layer,
	OpenBillingPortal.layer,
	RedirectToBilling.layer,
	SaveBillingCap.layer,
	AttachBillingPlan.layer,
	TrackBillingProduct.layer,
	ScrollToBillingUsage.layer,
	LinkBillingOrg.layer,
	UnlinkBillingOrg.layer,
	...detailsDialogLayers,
] as const
