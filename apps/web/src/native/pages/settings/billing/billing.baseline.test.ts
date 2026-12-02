// Baselines: the Foldkit /settings Billing tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"
import type * as BillingModel from "../../../../page/settings/billing/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const { Message: BillingMessage } = await import("../../../../page/settings/billing/model")
const { Message: DetailsMessage } = await import("../../../../page/settings/billing/details/model")
const { Message: CheckoutMessage } = await import("../../../../page/kit/checkout-return")
const { Message } = await import("../../../../page/settings/message")
const support = await import("../page/baseline-support")
const fx = await import("./fixture-billing")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")
const { BillingNotConfiguredError } = await import("@maple/domain/http")
const { ADMIN, MEMBER, BASELINE_NOW, entered, pageHtml, sessionAnswered, steps, customerAnswered } = support

type Msg = typeof BillingMessage.Type
const billing = (message: Msg) => Message.GotBillingMessage({ message })
const fail = () => Result.fail(toLoadFailure(new Error("The API is down")))

const at = (
	grants = ADMIN,
	customer = fx.paidCustomer(),
	search: Parameters<typeof entered>[0] = { tab: "billing" },
) =>
	steps(entered(search), [
		Message.ReadClock({ nowMs: BASELINE_NOW }),
		sessionAnswered({ grants }),
		customerAnswered(customer),
	])

const ACCOUNT = (account = fx.standaloneAccount()) =>
	billing(BillingMessage.CompletedFetchAccount({ result: Result.succeed(account) }))
const SPEND = [
	billing(BillingMessage.CompletedFetchPlans({ result: Result.succeed(fx.billingPlans()) })),
	billing(BillingMessage.CompletedFetchUsage({ result: Result.succeed(fx.billingUsage()) })),
	billing(BillingMessage.CompletedFetchDaily({ result: Result.succeed(fx.billingDaily()) })),
	billing(BillingMessage.CompletedFetchAiUsage({ result: Result.succeed(fx.billingAiUsage()) })),
]
const RECORDS = [
	billing(BillingMessage.CompletedFetchInvoices({ result: Result.succeed(fx.billingInvoices()) })),
	billing(BillingMessage.CompletedFetchProfile({ result: Result.succeed(fx.billingProfile()) })),
]
const CHOICES = billing(
	BillingMessage.CompletedFetchOrgChoices({ result: Result.succeed(fx.billingOrgChoices()) }),
)

const loadedAs = (grants = ADMIN, customer = fx.paidCustomer(), search?: Parameters<typeof entered>[0]) =>
	steps(at(grants, customer, search), [
		ACCOUNT(),
		...SPEND,
		...RECORDS,
		...(grants === ADMIN ? [CHOICES] : []),
	])
const loaded = loadedAs()
const payer = steps(at(), [
	ACCOUNT(fx.payerAccount()),
	...SPEND,
	...RECORDS,
	billing(BillingMessage.CompletedFetchAccountUsage({ result: Result.succeed(fx.billingAccountUsage()) })),
])
const member = steps(at(), [ACCOUNT(fx.memberAccount())])

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["account-loading", at()],
	["account-failed", steps(at(), [billing(BillingMessage.CompletedFetchAccount({ result: fail() }))])],
	["member", member],
	["member-viewer", steps(at(MEMBER), [ACCOUNT(fx.memberAccount())])],
	[
		"member-leave",
		steps(member, [billing(BillingMessage.ClickedUnlink({ orgId: fx.payerAccount().billingOrg.orgId }))]),
	],
	["spend-loading", steps(at(), [ACCOUNT()])],
	["loaded", loaded],
	["loaded-viewer", loadedAs(MEMBER)],
	[
		"usage-failed",
		steps(at(), [
			ACCOUNT(),
			...SPEND,
			billing(BillingMessage.CompletedFetchUsage({ result: fail() })),
			...RECORDS,
		]),
	],
	[
		"daily-failed",
		steps(at(), [
			ACCOUNT(),
			...SPEND.slice(0, 2),
			billing(BillingMessage.CompletedFetchDaily({ result: fail() })),
			...SPEND.slice(3),
			...RECORDS,
			CHOICES,
		]),
	],
	[
		"daily-empty",
		steps(at(), [
			ACCOUNT(),
			...SPEND.slice(0, 2),
			billing(BillingMessage.CompletedFetchDaily({ result: Result.succeed(fx.billingDaily(0)) })),
			...SPEND.slice(3),
			...RECORDS,
			CHOICES,
		]),
	],
	["breakdown-closed", steps(loaded, [billing(BillingMessage.ToggledBreakdown())])],
	[
		"cap-editing",
		steps(loaded, [
			billing(BillingMessage.ClickedEditCap({ featureId: "logs" })),
			billing(BillingMessage.ChangedCap({ value: "50" })),
		]),
	],
	[
		"cap-invalid",
		steps(loaded, [
			billing(BillingMessage.ClickedEditCap({ featureId: "logs" })),
			billing(BillingMessage.ChangedCap({ value: "-3" })),
		]),
	],
	[
		"capped",
		steps(at(ADMIN, fx.paidCustomer([{ featureId: "logs", overageLimit: 25 }])), [
			ACCOUNT(),
			...SPEND,
			...RECORDS,
			CHOICES,
		]),
	],
	["compare-open", steps(loaded, [billing(BillingMessage.ClickedCompare())])],
	[
		"records-failed",
		steps(at(), [
			ACCOUNT(),
			...SPEND,
			billing(BillingMessage.CompletedFetchInvoices({ result: fail() })),
			billing(
				BillingMessage.CompletedFetchProfile({
					result: Result.fail({
						isNotConfigured: false,
						failure: toLoadFailure(new Error("down")),
					}),
				}),
			),
		]),
	],
	[
		"profile-not-configured",
		steps(at(), [
			ACCOUNT(),
			...SPEND,
			billing(BillingMessage.CompletedFetchInvoices({ result: Result.succeed([]) })),
			billing(
				BillingMessage.CompletedFetchProfile({
					result: Result.fail({
						isNotConfigured: true,
						failure: toLoadFailure(
							new BillingNotConfiguredError({ message: "Billing is not configured" }),
						),
					}),
				}),
			),
		]),
	],
	["details-open", steps(loaded, [billing(BillingMessage.ClickedEditDetails())])],
	[
		"details-typed",
		steps(loaded, [
			billing(BillingMessage.ClickedEditDetails()),
			billing(
				BillingMessage.GotDetailsMessage({
					message: DetailsMessage.ChangedField({ field: "name", value: "Acme Holdings" }),
				}),
			),
		]),
	],
	["payer", payer],
	[
		"unlink-open",
		steps(payer, [billing(BillingMessage.ClickedUnlink({ orgId: fx.payerAccount().members[0]!.orgId }))]),
	],
	["link-open", steps(loaded, [billing(BillingMessage.ClickedLink())])],
	[
		"link-rejected",
		steps(loaded, [
			billing(BillingMessage.ChangedLinkOrg({ value: "org_globex" })),
			billing(BillingMessage.ClickedLink()),
			billing(BillingMessage.ClickedConfirmLink()),
			billing(
				BillingMessage.CompletedLink({
					orgName: "Globex",
					result: Result.fail({
						rejection: "Billing through another organization isn't enabled for Globex yet.",
						failure: toLoadFailure(new Error("rejected")),
					}),
				}),
			),
		]),
	],
	["trial", loadedAs(ADMIN, fx.trialCustomer(BASELINE_NOW))],
	[
		"trial-subscribing",
		steps(loadedAs(ADMIN, fx.trialCustomer(BASELINE_NOW)), [
			billing(BillingMessage.ClickedSubscribe({ planId: "startup" })),
		]),
	],
	[
		"checkout-confirming",
		loadedAs(ADMIN, fx.trialCustomer(BASELINE_NOW), { tab: "billing", checkout: "complete" }),
	],
	[
		"checkout-timed-out",
		steps(loadedAs(ADMIN, fx.trialCustomer(BASELINE_NOW), { tab: "billing", checkout: "complete" }), [
			billing(BillingMessage.GotCheckoutReturnMessage({ message: CheckoutMessage.ElapsedTimeout() })),
		]),
	],
]

describe("Foldkit /settings Billing baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})

export type { BillingModel }
