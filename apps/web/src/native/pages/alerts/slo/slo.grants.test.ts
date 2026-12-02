// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutSlo, searchSlo } from "../../../../page/alerts/shared/slo-test-fixtures"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { RefreshSloStatus } from "../../../queries/slo"
import { ENTRY_MODEL } from "./def"
import { sloFixtureProps } from "./fixtures"
import { DeleteSlo, SloMessage as Msg, ToggleSloAlerting } from "./messages"
import { alertingSwitch, button, given, inside, link, region, run, text } from "./scene"
import { SloPageNoDeps } from "./SloPage"

const DENIAL = Policy.denialFor("slos:manage").message
const down = toLoadFailure(new Error("warehouse down"))

describe("SLO page actions and grants", () => {
	it("an id that is not an SLO's reads nothing and says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SloPageNoDeps, sloFixtureProps(ORG, { rawSloId: "nope" }))
					s.given(ENTRY_MODEL, {})
					for (const name of [
						"grants",
						"destinations",
						"incidents",
						"chartRuntime",
						"themeColors",
					] as const)
						s.keepPending(name)
					s.expect(text("SLO not found")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed status read says so in place of the figures, and Try again reads it alone", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: down })
					s.expect(HtmlLocator.role("heading", { name: "Checkout API" })).toExist()
					s.expect(text("Couldn't read the SLO's status")).toExist()
					s.expect(text("Current SLI")).toBeAbsent()
					s.click(button("Try again")).expectExact(RefreshSloStatus)
					s.resolve(RefreshSloStatus, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("incidents that never sync say live sync is unavailable, and Retry reconnects", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ incidents: "failed" })
					s.expect(inside(region("Incidents"), text("Live sync is unavailable."))).toExist()
					s.click(inside(region("Incidents"), button("Try again"))).expectExact(
						ReconnectOrgCollections,
					)
					s.resolve(ReconnectOrgCollections, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("alerting lists who each tier notifies, and is said to be off when it is", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(inside(region("Alerting"), text("On-call webhook"))).toExist()
					s.expect(
						inside(region("Alerting"), text("Nobody, the incident still opens in the inbox")),
					).toExist()
					s.expect(alertingSwitch).toHaveAttribute("aria-checked", "true")
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ slo: searchSlo() })
					s.expect(inside(region("Alerting"), text("Burn-rate alerts are off"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the alerting switch PATCHes once and says what it did", async () => {
		const saved = checkoutSlo({
			alerting: { enabled: false, critical_destination_ids: [], warning_destination_ids: [] },
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(alertingSwitch).expectExact(ToggleSloAlerting)
					expect(s.pending[0]?.command.args).toMatchObject({ enabled: false })
					// While the PATCH runs the switch is held: a second click cannot start another.
					s.keepPending(ToggleSloAlerting)
						.expect(alertingSwitch)
						.toHaveAttribute("aria-disabled", "true")
					s.resolve(ToggleSloAlerting, Msg.SucceededToggleAlerting({ slo: saved }))
					s.expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toEqual({
						type: "success",
						title: "Alerting turned off",
						description: "",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Delete confirms, deletes once and goes back to the SLOs tab", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button("Delete"))
					s.click(inside(HtmlLocator.role("alertdialog"), button("Delete SLO"))).expectExact(
						DeleteSlo,
					)
					s.resolve(DeleteSlo, Msg.SucceededDeleteSlo())
					s.expectExact(Navigate)
					expect(s.pending[0]?.command.args).toEqual({
						url: "/alerts/slos",
						isReplace: true,
						toast: { type: "success", title: "SLO deleted", description: "" },
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member sees edit, delete and the alerting switch locked, with who can use them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: Policy.grantsOf(["org:member"]) })
					s.expect(link("Edit")).toBeAbsent()
					s.expect(button("Edit")).toBeDisabled()
					s.expect(button("Delete")).toBeDisabled()
					s.expect(HtmlLocator.role("group", { name: DENIAL })).toExist()
					s.expect(alertingSwitch).toHaveAttribute("aria-disabled", "true")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a custom role holding only Manage SLOs and budgets can edit, delete and switch alerting", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: Policy.grantsOf(["org:custom"], ["slos:manage"]) })
					s.expect(link("Edit")).toExist()
					s.expect(button("Delete")).toBeDisabled(false)
					s.expect(HtmlLocator.role("group", { name: DENIAL })).toBeAbsent()
					s.click(alertingSwitch).expectExact(ToggleSloAlerting)
					s.resolve(ToggleSloAlerting, Msg.FailedToggleAlerting({ failure: down }))
					s.expectExact(ShowToast).resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
