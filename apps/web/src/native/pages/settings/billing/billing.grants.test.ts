// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { denialReason } from "../../../model/kit/session-grants"
import { SETTINGS_NOW } from "../page/fixtures"
import { BillingTab } from "./BillingTab"
import { gatedReadsOf } from "./model"
import * as fx from "./fixture-billing"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ADMIN = Policy.grantsOf(["org:admin"])
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
/** A custom role holding `billing:manage`: the permission opens the controls, not the role. */
const PAYER_ROLE: ReadonlyArray<Policy.Permission> = [...Policy.grantsOf(["org:analyst"]), "billing:manage"]

const loadedScene = (grants: ReadonlyArray<Policy.Permission>, account = fx.standaloneAccount()) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(BillingTab, {
			orgId: "org_parity",
			grants,
			isKnownMember: true,
			isClerk: true,
			nowMs: SETTINGS_NOW,
			timeZone: "UTC",
			isReturning: false,
		})
		s.loaded("themeColors", {})
		s.loaded("chartRuntime", {})
		s.loaded("customer", fx.paidCustomer())
		s.loaded("plans", fx.billingPlans())
		s.loaded("usage", fx.billingUsage())
		s.loaded("daily", fx.billingDaily())
		s.loaded("aiUsage", fx.billingAiUsage())
		s.loaded("account", account)
		if (account.role !== "member") {
			s.loaded("invoices", fx.billingInvoices())
			s.loaded("profile", fx.billingProfile())
			s.keepPending("ruleStats")
			s.expectMount(
				MountChart({
					chartId: "billing-spend",
					ariaLabel: "Cumulative spend this cycle",
					renderer: "canvas",
					reportPlot: false,
				}),
			)
			s.expectMount(MirrorTooltipBody({}))
		}
		if (account.role === "standalone" && Policy.can(grants, "billing:manage")) s.loaded("orgChoices", [])
		return s
	})

const CASES = [
	["an admin", ADMIN],
	["an engineer", ENGINEER],
	["a member", MEMBER],
	["a custom role with billing:manage", PAYER_ROLE],
] as const

describe("/settings Billing grants", () => {
	it.each(CASES)(
		"%s changes the plan, caps and details only with `billing:manage`",
		async (_name, grants) => {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* loadedScene(grants)
						const can = Policy.can(grants, "billing:manage")
						const manage = HtmlLocator.role("button", { name: "Manage billing" })
						const editCap = HtmlLocator.role("button", { name: "Edit Logs cap" })
						const editDetails = HtmlLocator.role("button", { name: "Edit" })
						const notice = Locator.text(denialReason("billing:manage"))
						if (can) {
							s.expect(manage).toExist()
							s.expect(editCap).toExist()
							s.expect(HtmlLocator.role("button", { name: "Compare plans" })).toExist()
							s.expect(notice).toBeAbsent()
						} else {
							s.expect(manage).toBeDisabled()
							s.expect(editCap).toBeDisabled()
							s.expect(editDetails).toBeDisabled()
							// The picker is for those who can buy: no Compare plans at all.
							s.expect(HtmlLocator.role("button", { name: "Compare plans" })).toBeAbsent()
							s.expect(notice).toExist()
						}
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it.each(CASES)(
		"%s stops a member org's billing link only with `billing:manage`",
		async (_name, grants) => {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* loadedScene(grants, fx.memberAccount())
						const stop = HtmlLocator.role("button", { name: "Stop billing through Acme" })
						s.expect(Locator.text("Billed through Acme")).toExist()
						if (Policy.can(grants, "billing:manage")) s.expect(stop).toExist()
						else s.expect(stop).toBeDisabled()
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it("enables accountUsage only when the viewer has billing:manage or full telemetry:read", () => {
		const payerAccount = fx.payerAccount()
		expect(gatedReadsOf(payerAccount, { grants: [], isClerk: true }).accountUsage).toBe(false)
		expect(
			gatedReadsOf(payerAccount, { grants: ["telemetry:read_scoped"], isClerk: true }).accountUsage,
		).toBe(false)
		expect(gatedReadsOf(payerAccount, { grants: ["telemetry:read"], isClerk: true }).accountUsage).toBe(
			true,
		)
		expect(gatedReadsOf(payerAccount, { grants: ["billing:manage"], isClerk: true }).accountUsage).toBe(
			true,
		)
	})
})
