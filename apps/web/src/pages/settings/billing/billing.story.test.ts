import { Component } from "effect/ui"
import { HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Number as Num, Option, Ref, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { RefreshCustomer, ShowToast } from "../../../app-requests"
import { SETTINGS_NOW } from "../page/fixtures"
import { BillingTab } from "./BillingTab"
import {
	AttachBillingPlan,
	dropCustomerFor,
	LinkBillingOrg,
	RedirectToBilling,
	RefreshBilling,
	SaveBillingCap,
	TrackBillingProduct,
	UnlinkBillingOrg,
	WaitCheckoutPoll,
	WaitCheckoutTimeout,
} from "./commands"
import { AddBillingTaxId, DetailsDialog, DetailsDialogEvents, SaveBillingDetails } from "./DetailsDialog"
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import * as fx from "./fixture-billing"
import { BillingTabEvents, BillingTabMessage as Msg, gatedReadsOf } from "./model"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
type Pending = {
	readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }>
}
const argsOf = (s: Pending) => s.pending[0]?.command.args
/** The args of the pending run of `command`. */
const argsFor = (s: Pending, command: { readonly key: string }) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (entry) => entry.command.name === command.key))?.command
		.args

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const props = (
	overrides: Partial<{
		grants: ReadonlyArray<Policy.Permission>
		isReturning: boolean
		returningPlanId: string
		isClerk: boolean
	}> = {},
) => ({
	orgId: "org_parity",
	grants: overrides.grants ?? ADMIN,
	isKnownMember: true,
	isClerk: overrides.isClerk ?? true,
	nowMs: SETTINGS_NOW,
	timeZone: "UTC",
	isReturning: overrides.isReturning ?? false,
	returningPlanId: overrides.returningPlanId ?? null,
})

const BASE_READS = [
	"customer",
	"plans",
	"usage",
	"daily",
	"aiUsage",
	"account",
	"themeColors",
	"chartRuntime",
] as const

type Loads = Readonly<{ account?: ReturnType<typeof fx.standaloneAccount>; customer?: BillingCustomer }>

/** The tab with every read answered for a paying org. */
const loaded = (overrides: Parameters<typeof props>[0] = {}, loads: Loads = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(BillingTab, props(overrides))
		const account = loads.account ?? fx.standaloneAccount()
		const reads = gatedReadsOf(account, props(overrides))
		s.loaded("themeColors", {})
		s.loaded("chartRuntime", {})
		s.loaded("customer", loads.customer ?? fx.paidCustomer())
		s.loaded("plans", fx.billingPlans())
		s.loaded("usage", fx.billingUsage())
		s.loaded("daily", fx.billingDaily())
		s.loaded("aiUsage", fx.billingAiUsage())
		s.loaded("account", account)
		if (reads.records) {
			s.loaded("invoices", fx.billingInvoices())
			s.loaded("profile", fx.billingProfile())
			s.keepPending("ruleStats")
		}
		if (reads.accountUsage) s.loaded("accountUsage", fx.billingAccountUsage())
		if (reads.orgChoices) s.loaded("orgChoices", fx.billingOrgChoices())
		return s
	})

const ADD_ON = {
	...Option.getOrThrow(Arr.head(fx.billingPlans())),
	id: "bringyourowncloud",
	name: "Bring your own cloud",
	addOn: true,
	customerEligibility: { status: "available" },
}

const scene = (
	overrides: Parameters<typeof props>[0] = {},
	account = fx.standaloneAccount(),
	plans = fx.billingPlans(),
	/** The credit read fails for an org that used this many credits. */
	options: Readonly<{ failedWithCredits?: number }> = {},
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(BillingTab, props(overrides))
		s.loaded("themeColors", {})
		s.loaded("chartRuntime", {})
		s.loaded("customer", fx.paidCustomer())
		s.loaded("plans", plans)
		s.loaded("usage", fx.billingUsage(options.failedWithCredits))
		// No ingest yet, so the spend chart draws its empty state and no chart mounts.
		s.loaded("daily", fx.billingDaily(0))
		if (options.failedWithCredits === undefined) s.loaded("aiUsage", fx.billingAiUsage())
		else s.loadFailed("aiUsage", toLoadFailure("boom"))
		s.loaded("account", account)
		s.loaded("invoices", [])
		s.loaded("profile", fx.billingProfile())
		s.loaded("orgChoices", [])
		// The failed read's row stands in for the chart.
		if (options.failedWithCredits !== undefined) return s.keepPending("ruleStats")
		s.expectMount(
			MountChart({
				chartId: "billing-spend",
				ariaLabel: "Cumulative spend this cycle",
				renderer: "canvas",
				reportPlot: false,
			}),
		)
		s.expectMount(MirrorTooltipBody({}))
		return s
	})

describe("Billing tab", () => {
	it("a failed credit read is an error when the bill charges for credits", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene({}, fx.standaloneAccount(), fx.billingPlans(), {
					failedWithCredits: 40,
				})
				s.expect(Locator.text("Couldn't load AI credits")).toExist()
				s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RefreshBilling)
				expect(argsFor(s, RefreshBilling)).toEqual({ reads: ["daily", "aiUsage"] })
				s.resolve(RefreshBilling, Component.noop)
			}),
		))

	it("a member org never asks for invoices or details; only a payer with members reads their volume", async () => {
		expect.soft(gatedReadsOf(null, props())).toEqual({
			records: false,
			accountUsage: false,
			orgChoices: false,
		})
		expect.soft(gatedReadsOf(fx.memberAccount(), props())).toEqual({
			records: false,
			accountUsage: false,
			orgChoices: false,
		})
		expect.soft(gatedReadsOf(fx.standaloneAccount(), props())).toEqual({
			records: true,
			accountUsage: false,
			orgChoices: true,
		})
		expect.soft(gatedReadsOf(fx.payerAccount(), props()).accountUsage).toBe(true)
		// Linking needs admin on both sides, and the viewer's other orgs are known only in Clerk mode.
		expect.soft(gatedReadsOf(fx.standaloneAccount(), props({ grants: MEMBER })).orgChoices).toBe(false)
		expect.soft(gatedReadsOf(fx.standaloneAccount(), props({ isClerk: false })).orgChoices).toBe(false)

		// a cap is saved for the open row, and the save reads the customer and daily spend again
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedEditCap({ featureId: "logs" }))
				s.resolve(HtmlCommand.Focus, { found: true })
				s.send(Msg.ChangedCap({ value: "50" }))
				s.send(Msg.ClickedSaveCap()).expectExact(SaveBillingCap)
				expect(argsOf(s)).toMatchObject({ featureId: "logs", overageLimit: 50 })
				s.resolve(SaveBillingCap, Msg.SavedCap({ featureId: "logs", label: "Logs" }))
				expect(s.model.editingCap).toBeNull()
				expect(argsFor(s, RefreshBilling)).toEqual({ reads: ["customer", "daily"] })
				expect(argsFor(s, RefreshCustomer)).toMatchObject({
					toast: { type: "success", title: "Logs cap saved" },
				})
				s.resolve(RefreshBilling, Component.noop)
				s.resolve(RefreshCustomer, Component.noop)
			}),
		)

		// text that is not a number keeps the cap editor from saving
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedEditCap({ featureId: "traces" }))
				s.resolve(HtmlCommand.Focus, { found: true })
				s.send(Msg.ChangedCap({ value: "1e3" }))
				s.send(Msg.ClickedSaveCap()).expectNone()
				expect(s.model).toMatchObject({ editingCap: "traces", isSavingCap: false })
			}),
		)

		// a return from Stripe polls the customer until it carries the plan, then settles the marker
		await run(
			Effect.gen(function* () {
				const s = yield* Story.make(BillingTab, props({ isReturning: true }))
				Arr.forEach(BASE_READS, (read) => (read === "customer" ? undefined : s.keepPending(read)))
				expect(s.model.checkoutReturn).toBe("Confirming")
				s.keepPending(WaitCheckoutTimeout)
				s.resolve(WaitCheckoutPoll, Msg.ElapsedPoll())
				expect(argsFor(s, RefreshBilling)).toEqual({ reads: ["customer"] })
				expect(Arr.some(s.pending, (entry) => entry.command.name === "billing/WaitPoll")).toBe(true)
				s.resolve(RefreshBilling, Component.noop)
				s.keepPending(WaitCheckoutPoll)
				// A plan-less customer keeps waiting; a paid plan ends the wait.
				s.loaded("customer", new BillingCustomer({ id: "org_parity", subscriptions: [] }))
				expect(s.model.checkoutReturn).toBe("Confirming")
				s.loaded("customer", fx.paidCustomer())
				s.send(Msg.ConfirmedCheckout()).emitted(
					BillingTabEvents.SettledCheckout({ isConfirmed: true }),
				)
				expect(s.model.checkoutReturn).toBe("Idle")
				expect(argsFor(s, TrackBillingProduct)).toEqual({
					event: "plan_checkout_returned",
					props: { confirmed: true },
				})
				s.resolve(TrackBillingProduct, Component.noop)
				// The timers that land after the plan showed up change nothing.
				s.resolve(WaitCheckoutTimeout, Msg.ElapsedTimeout())
				s.resolve(WaitCheckoutPoll, Msg.ElapsedPoll()).expectNone()
				expect(s.model.checkoutReturn).toBe("Idle")
			}),
		)

		// the wait gives up after the timeout with the notice, and an idle tab never polls
		await run(
			Effect.gen(function* () {
				const s = yield* Story.make(BillingTab, props({ isReturning: true }))
				Arr.forEach(BASE_READS, (read) => s.keepPending(read))
				s.keepPending(WaitCheckoutPoll)
				s.resolve(WaitCheckoutTimeout, Msg.ElapsedTimeout()).emitted(
					BillingTabEvents.SettledCheckout({ isConfirmed: false }),
				)
				expect(s.model.checkoutReturn).toBe("TimedOut")
				s.resolve(TrackBillingProduct, Component.noop)
				// A poll that lands after the wait gave up reads nothing and waits no more.
				s.resolve(WaitCheckoutPoll, Msg.ElapsedPoll()).expectNone()
				const idle = yield* Story.make(BillingTab, props())
				Arr.forEach(BASE_READS, (read) => idle.keepPending(read))
				expect(Arr.some(idle.pending, (entry) => entry.command.name === "billing/WaitPoll")).toBe(
					false,
				)
			}),
		)
	})

	it("a checkout link records plan_checkout_started before the redirect", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedSubscribe({ planId: "startup" })).expectExact(AttachBillingPlan)
				s.resolve(
					AttachBillingPlan,
					Msg.AttachedPlan({ planId: "startup", paymentUrl: "https://checkout.stripe.com/x" }),
				)
				// Tracking runs before the redirect unloads the page.
				const names = Arr.map(s.pending, (entry) => entry.command.name)
				expect(names.indexOf(TrackBillingProduct.key)).toBeLessThan(
					names.indexOf(RedirectToBilling.key),
				)
				expect(argsFor(s, TrackBillingProduct)).toEqual({
					event: "plan_checkout_started",
					props: { plan_id: "startup" },
				})
				// The button stays busy through the redirect: a second click is a 409 from Autumn.
				expect(s.model.attaching).toBe("startup")
				s.resolve(TrackBillingProduct, Component.noop)
				s.resolve(RedirectToBilling, Component.noop)
			}),
		)

		// a member admin stops billing through the payer after confirming
		await run(
			Effect.gen(function* () {
				const s = yield* loaded({}, { account: fx.memberAccount() })
				s.send(Msg.ClickedUnlink({ orgId: fx.memberAccount().orgId }))
				expect(s.model.isUnlinkOpen).toBe(true)
				s.send(Msg.ClickedConfirmUnlink()).expectExact(UnlinkBillingOrg)
				expect(argsOf(s)).toEqual({ orgId: "org_parity", isSelf: true })
				s.resolve(UnlinkBillingOrg, Msg.Unlinked({ isSelf: true })).expectExact(RefreshCustomer)
				expect(argsOf(s)).toMatchObject({
					toast: { title: "This organization now has its own billing" },
				})
				s.resolve(RefreshCustomer, Component.noop)
				expect(s.model.isUnlinkOpen).toBe(false)
			}),
		)

		// a billing org removes a member it pays for, and that toast never refreshes our customer
		await run(
			Effect.gen(function* () {
				const s = yield* loaded({}, { account: fx.payerAccount() })
				s.send(Msg.ClickedUnlink({ orgId: fx.payerAccount().members[1]!.orgId }))
				s.send(Msg.ClickedConfirmUnlink()).expectExact(UnlinkBillingOrg)
				expect(argsOf(s)).toEqual({ orgId: "org_eu", isSelf: false })
				s.resolve(UnlinkBillingOrg, Msg.Unlinked({ isSelf: false })).expectExact(ShowToast)
				expect(argsOf(s)).toMatchObject({
					type: "success",
					title: "Organization removed from billing",
				})
				s.resolve(ShowToast, Component.noop)
			}),
		)

		// a standalone admin picks another org and links billing to it
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedLinkOrg({ value: "org_globex" }))
				s.send(Msg.ClickedLink())
				expect(s.model.isLinkOpen).toBe(true)
				s.send(Msg.ClickedConfirmLink()).expectExact(LinkBillingOrg)
				expect(argsOf(s)).toEqual({ billingOrgId: "org_globex", orgName: "Globex" })
				s.resolve(LinkBillingOrg, Msg.LinkedOrg({ orgName: "Globex" })).expectExact(RefreshCustomer)
				expect(argsOf(s)).toMatchObject({ toast: { title: "Now billed through Globex" } })
				s.resolve(RefreshCustomer, Component.noop)
				expect(s.model.isLinkOpen).toBe(false)
			}),
		)

		// a refused link keeps the server's reason; an unexplained one toasts
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedLink())
				s.send(Msg.ClickedConfirmLink())
				s.resolve(
					LinkBillingOrg,
					Msg.FailedLink({ rejection: "Not enabled for Acme yet.", error: "x" }),
				)
				expect(s.model.linkRejection).toBe("Not enabled for Acme yet.")
				s.send(Msg.ClickedLink())
				expect(s.model.linkRejection).toBeNull()
				s.send(Msg.ClickedConfirmLink())
				s.resolve(LinkBillingOrg, Msg.FailedLink({ rejection: null, error: "down" })).expectExact(
					ShowToast,
				)
				s.resolve(ShowToast, Component.noop)
			}),
		)

		// billing details open on the profile on file and save every address line
		await run(
			Effect.gen(function* () {
				const s = yield* Story.make(DetailsDialog, { profile: fx.billingProfile(), open: true })
				expect(s.model.name).toBe("Acme Inc.")
				s.send({ _tag: "ChangedField", field: "name", value: "Acme Retail Ltd" })
				s.send({ _tag: "SubmittedDetails" }).expectExact(SaveBillingDetails)
				expect(argsOf(s)).toMatchObject({
					payload: {
						name: "Acme Retail Ltd",
						address: {
							line1: "1 Market Street",
							line2: null,
							city: "San Francisco",
							postalCode: "94105",
							country: "US",
						},
					},
				})
				s.resolve(SaveBillingDetails, { _tag: "SavedDetails" }).emitted(DetailsDialogEvents.Closed())
				expect(argsOf(s)).toMatchObject({ type: "success", title: "Billing details saved" })
				s.resolve(ShowToast, Component.noop)
			}),
		)

		// a tax ID typed but not added goes with Save; the dialog closes once it is in, and stays if refused
		await run(
			Effect.gen(function* () {
				const s = yield* Story.make(DetailsDialog, { profile: fx.billingProfile(), open: true })
				s.send({ _tag: "PickedTaxType", value: "eu_vat" })
				s.send({ _tag: "ChangedTaxValue", value: " DE123456789 " })
				s.send({ _tag: "SubmittedDetails" })
				s.resolve(SaveBillingDetails, { _tag: "SavedDetails" })
				s.expectExact(ShowToast, AddBillingTaxId)
				expect(argsFor(s, AddBillingTaxId)).toMatchObject({
					payload: { type: "eu_vat", value: "DE123456789" },
				})
				s.resolve(ShowToast, Component.noop)
				s.resolve(AddBillingTaxId, { _tag: "FailedAddTax", error: "Not a VAT number" })
				expect(s.model.taxValue).toBe(" DE123456789 ")
				s.resolve(ShowToast, Component.noop)
				s.send({ _tag: "SubmittedDetails" })
				s.resolve(SaveBillingDetails, { _tag: "SavedDetails" })
				s.resolve(ShowToast, Component.noop)
				s.resolve(AddBillingTaxId, { _tag: "AddedTax" }).emitted(DetailsDialogEvents.Closed())
				s.resolve(ShowToast, Component.noop)
			}),
		)
	})

	it("the AI credits row links to its breakdown page; dropped bytes say they are not billed", async () => {
		const stats = Schema.decodeSync((await import("@maple/domain/http/v2")).V2IngestRuleStats)({
			object: "ingest_rule_stats",
			start_time: "2026-11-01T00:00:00.000Z",
			end_time: "2026-11-20T00:00:00.000Z",
			rules: [],
			signals: [
				{
					signal: "logs",
					matched: 10,
					dropped: 10,
					dropped_bytes: 2_500_000_000,
					redacted_values: 0,
					parse_failed: 0,
				},
				{
					signal: "traces",
					matched: 3,
					dropped: 0,
					dropped_bytes: 0,
					redacted_values: 3,
					parse_failed: 0,
				},
			],
			hourly: [],
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene()
					s.loaded("ruleStats", stats)
					s.expect(Locator.text("2.50 GB dropped by rules, not billed")).toExist()
					s.expect(Locator.text("0.00 GB dropped by rules, not billed")).toBeAbsent()
					s.expect(HtmlLocator.role("link", { name: "Details" })).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// Compare plans states the DPA and the audits in progress
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene()
					s.keepPending("ruleStats")
					s.click(HtmlLocator.role("button", { name: "Compare plans" }))
					s.expect(
						Locator.text("DPA available · SOC 2 Type II and ISO 27001 in progress"),
					).toExist()
					s.expect(HtmlLocator.role("link", { name: "Request the DPA" })).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// the plan's Add opens the picker, and the add-on is bought from there
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({}, undefined, [
						...Arr.map(fx.billingPlans(), (plan) => ({
							...plan,
							customerEligibility: { status: "active" },
						})),
						ADD_ON,
					])
					s.keepPending("ruleStats")
					s.click(HtmlLocator.role("button", { name: "Add" }))
					s.click(HtmlLocator.role("button", { name: "Add Bring your own cloud" }))
					s.expectExact(AttachBillingPlan)
					expect(argsFor(s, AttachBillingPlan)).toEqual({ planId: "bringyourowncloud" })
					s.resolve(AttachBillingPlan, Msg.FailedAttach({ error: "Card declined" }))
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("a refresh of the customer drops the answer the app holds, and any other refresh keeps it", () =>
	run(
		Effect.gen(function* () {
			const drops = yield* Ref.make(0)
			const refresh = dropCustomerFor({ drop: Ref.update(drops, Num.increment) })
			yield* refresh({ reads: ["plans"] })
			expect(yield* Ref.get(drops)).toBe(0)
			yield* refresh({ reads: ["customer"] })
			expect(yield* Ref.get(drops)).toBe(1)
		}),
	))
