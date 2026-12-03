// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`billing.baseline.test.ts`).
import { BillingNotConfiguredError, type BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { SettingsSearch } from "../../../../route/search"
import {
	type BillingAnswers,
	type SettingsSeeds,
	SETTINGS_NOW,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import * as fx from "./fixture-billing"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const DOWN = () => Effect.fail(toLoadFailure(new Error("The API is down")))

const SPEND: BillingAnswers = {
	plans: Effect.succeed(fx.billingPlans()),
	usage: Effect.succeed(fx.billingUsage()),
	daily: Effect.succeed(fx.billingDaily()),
	aiUsage: Effect.succeed(fx.billingAiUsage()),
}
const RECORDS: BillingAnswers = {
	invoices: Effect.succeed(fx.billingInvoices()),
	profile: Effect.succeed(fx.billingProfile()),
}
const STANDALONE: BillingAnswers = { account: Effect.succeed(fx.standaloneAccount()) }
const CHOICES: BillingAnswers = { orgChoices: Effect.succeed(fx.billingOrgChoices()) }
const LOADED: BillingAnswers = { ...STANDALONE, ...SPEND, ...RECORDS, ...CHOICES }
const PAYER: BillingAnswers = {
	account: Effect.succeed(fx.payerAccount()),
	...SPEND,
	...RECORDS,
	accountUsage: Effect.succeed(fx.billingAccountUsage()),
}
const MEMBER_ACCOUNT: BillingAnswers = { account: Effect.succeed(fx.memberAccount()) }

type Case = Readonly<{
	billing: BillingAnswers
	seeds?: SettingsSeeds["billing"]
	grants?: ReadonlyArray<Policy.Permission>
	customer?: BillingCustomer
	search?: typeof SettingsSearch.Type
}>

const TRIAL = fx.trialCustomer(SETTINGS_NOW)
const RETURNING = { tab: "billing", checkout: "complete" } as const

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["account-loading", { billing: {} }],
	["account-failed", { billing: { account: DOWN() } }],
	["member", { billing: MEMBER_ACCOUNT }],
	["member-viewer", { billing: MEMBER_ACCOUNT, grants: MEMBER }],
	[
		"member-leave",
		{
			billing: MEMBER_ACCOUNT,
			seeds: { unlinkOrgId: fx.payerAccount().billingOrg.orgId, isUnlinkOpen: true },
		},
	],
	["spend-loading", { billing: STANDALONE }],
	["loaded", { billing: LOADED }],
	["loaded-viewer", { billing: { ...STANDALONE, ...SPEND, ...RECORDS }, grants: MEMBER }],
	["usage-failed", { billing: { ...STANDALONE, ...SPEND, usage: DOWN(), ...RECORDS } }],
	["daily-failed", { billing: { ...LOADED, daily: DOWN() } }],
	["daily-empty", { billing: { ...LOADED, daily: Effect.succeed(fx.billingDaily(0)) } }],
	["breakdown-closed", { billing: LOADED, seeds: { isBreakdownOpen: false } }],
	["cap-editing", { billing: LOADED, seeds: { editingCap: "logs", capDraft: "50" } }],
	["cap-invalid", { billing: LOADED, seeds: { editingCap: "logs", capDraft: "-3" } }],
	["capped", { billing: LOADED, customer: fx.paidCustomer([{ featureId: "logs", overageLimit: 25 }]) }],
	["compare-open", { billing: LOADED, seeds: { isCompareOpen: true } }],
	[
		"records-failed",
		{
			billing: {
				...STANDALONE,
				...SPEND,
				invoices: DOWN(),
				profile: Effect.fail({ isNotConfigured: false, failure: toLoadFailure(new Error("down")) }),
			},
		},
	],
	[
		"profile-not-configured",
		{
			billing: {
				...STANDALONE,
				...SPEND,
				invoices: Effect.succeed([]),
				profile: Effect.fail({
					isNotConfigured: true,
					failure: toLoadFailure(
						new BillingNotConfiguredError({ message: "Billing is not configured" }),
					),
				}),
			},
		},
	],
	["details-open", { billing: LOADED, seeds: { isDetailsOpen: true } }],
	["payer", { billing: PAYER }],
	[
		"unlink-open",
		{
			billing: PAYER,
			seeds: { unlinkOrgId: fx.payerAccount().members[0]?.orgId ?? null, isUnlinkOpen: true },
		},
	],
	["link-open", { billing: LOADED, seeds: { isLinkOpen: true } }],
	[
		"link-rejected",
		{
			billing: LOADED,
			seeds: {
				linkOrgId: fx.billingOrgChoices()[1]?.orgId ?? null,
				linkRejection: "Billing through another organization isn't enabled for Globex yet.",
			},
		},
	],
	["trial", { billing: LOADED, customer: TRIAL }],
	["trial-subscribing", { billing: LOADED, customer: TRIAL, seeds: { attaching: "startup" } }],
	["checkout-confirming", { billing: LOADED, customer: TRIAL, search: RETURNING }],
	[
		"checkout-timed-out",
		{ billing: LOADED, customer: TRIAL, search: RETURNING, seeds: { checkoutReturn: "TimedOut" } },
	],
]

describe("/settings Billing parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ page: { nowMs: SETTINGS_NOW }, billing: state.seeds ?? {} }),
				settingsFixtureProps(state.search ?? { tab: "billing" }),
				settingsFixtureLayer({
					session: Effect.succeed(sessionOf(state.grants ?? ADMIN)),
					customer: Effect.succeed(state.customer ?? fx.paidCustomer()),
					billing: state.billing,
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
