import { Select, SelectEvents } from "@maple/views/kit/Select"
import { SloPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"

import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema, type Scope } from "effect"
import { expect, it } from "vitest"

import { SLO_NOT_FOUND_CODE } from "../model/shared/slo-commands"
import { searchSlo } from "../model/shared/slo-test-fixtures"
import { DESTINATION_ID, destinationRow, ORG } from "../../../kit/alert-test-rows"
import { Navigate } from "../../../app-requests"
import { RefreshSlo } from "../../../queries/slo"
import { sloFormFixtureProps } from "./fixtures"
import { RetryServices, SaveSlo, SloFormMessage } from "./messages"
import { ENTRY_MODEL, SloFormPageNoDeps } from "./SloFormPage"
import { CRITICAL_MENU_ID, WARNING_MENU_ID } from "./view"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const button = (name: string) => HtmlLocator.role("button", { name })
const text = (value: string) => Locator.text(value)
const CUSTOM_TARGET = HtmlLocator.role("textbox", { name: "Custom target" })

/** The form on a session holding `grants`, with the org's services and one destination synced. */
const given = (
	grants: ReadonlyArray<Policy.Permission> = ENGINEER,
	search: { readonly sloId?: string } = {},
	existing?: ReturnType<typeof searchSlo>,
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(SloFormPageNoDeps, sloFormFixtureProps(ORG, search, { grants }))
		const answers = { services: ["checkout", "search"], destinations: [destinationRow()], grants }
		if (existing === undefined) s.given(ENTRY_MODEL, answers)
		else s.given(ENTRY_MODEL, { ...answers, existing })
		return s
	})

/** A form named "Checkout API" on the checkout service: ready to save. */
const named = Effect.gen(function* () {
	const s = yield* given()
	s.type(HtmlLocator.role("textbox", { name: "Name" }), "Checkout API")
	s.childEmit(Select, "slo-serviceName", SelectEvents.ChangedValue({ value: "checkout" }))
	return s
})

it("a services read that failed says so and can be retried, not that nothing is traced", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					SloFormPageNoDeps,
					sloFormFixtureProps(ORG, {}, { grants: ENGINEER }),
				)
				s.given(ENTRY_MODEL, { destinations: [destinationRow()], grants: ENGINEER })
				s.expect(text("Loading services…")).toExist()
				s.loadFailed("services", toLoadFailure(new Error("upstream timed out")))
				s.expect(text("No services traced in the last day")).toBeAbsent()
				s.expect(text("Couldn't load services")).toExist()
				s.click(button("Try again")).expectExact(RetryServices)
				s.resolve(RetryServices, Component.noop)
			}),
		),
	).resolves.toBeUndefined())

it("SLO form", async () => {
	// the destinations a tier notifies are picked from the org's and can be removed
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* named
				s.childEmit(Menu, WARNING_MENU_ID, MenuEvents.SelectedItem({ value: DESTINATION_ID }))
				s.expect(button("Stop notifying On-call webhook")).toHaveCount(1)
				// A value the org has no destination under is not added.
				s.childEmit(Menu, CRITICAL_MENU_ID, MenuEvents.SelectedItem({ value: "dest_unknown" }))
				s.expect(button("Stop notifying On-call webhook")).toHaveCount(1)
				s.click(button("Stop notifying On-call webhook"))
				s.expect(button("Stop notifying On-call webhook")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// a low target reads the burn its tiers really fire at, and says what capped them
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* named
				s.click(button("Custom"))
				s.type(CUSTOM_TARGET, "90")
				s.expect(text("Pages when the budget burns at 8x over 1h and 5m.")).toExist()
				s.expect(text("14.4x over 1h and 5m")).toBeAbsent()
				s.expect(
					text(
						"A target of 90% can burn at most 10x, so the critical tier fires at 8x, not 14.4x.",
					),
				).toExist()
				// At 50% a total outage burns 2x: every tier is capped at 1.6x.
				s.type(CUSTOM_TARGET, "50")
				s.expect(text("Pages when the budget burns at 1.6x over 1h and 5m.")).toExist()
				s.expect(text("A target of 50% can burn at most 2x, so no tier fires above 1.6x.")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// editing reads the SLO and fills the form from it
	await expect(
		run(
			Effect.gen(function* () {
				const slo = searchSlo({ target_percent: 99.7 })
				const s = yield* given(ENGINEER, { sloId: Schema.encodeSync(SloPublicId)(slo.id) }, slo)
				s.expect(HtmlLocator.role("heading", { name: "Edit SLO" })).toExist()
				s.expect(HtmlLocator.role("textbox", { name: "Name" })).toHaveValue("Search latency")
				s.expect(button("Latency")).toHaveAttribute("aria-pressed", "true")
				s.expect(button("500ms")).toHaveAttribute("aria-pressed", "true")
				// 99.7 is off the presets, so it reads as a custom target.
				s.expect(CUSTOM_TARGET).toHaveValue("99.7")
				s.expect(button("28 days")).toHaveAttribute("aria-pressed", "true")
				s.click(button("Save changes")).expectExact(SaveSlo)
				expect(s.pending[0]?.command.args).toMatchObject({
					editingId: slo.id,
					payload: {
						service_name: "search",
						sli: { type: "latency", threshold_ms: 500 },
						target_percent: 99.7,
						window_days: 28,
						alerting: { enabled: false },
					},
				})
				s.resolve(SaveSlo, SloFormMessage.SucceededSave({ slo }))
				// An edit is not a creation: no product event.
				s.expectExact(Navigate).resolve(Navigate, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// a member is told which permission changes SLOs
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given(MEMBER)
				s.expect(text(Policy.denialFor("slos:manage").message)).toExist()
				s.expect(button("Create SLO")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("an SLO that failed to load can be read again, and a deleted one says so", () =>
	expect(
		run(
			Effect.gen(function* () {
				const failing = (failure: LoadFailure) =>
					Effect.gen(function* () {
						const sloId = Schema.encodeSync(SloPublicId)(searchSlo().id)
						const s = yield* HtmlScene.make(
							SloFormPageNoDeps,
							sloFormFixtureProps(ORG, { sloId }, { grants: ENGINEER }),
						)
						s.given(ENTRY_MODEL, { services: [], destinations: [], grants: ENGINEER })
						return s.loadFailed("existing", failure)
					})
				const down = toLoadFailure(new Error("upstream timed out"))
				const failed = yield* failing(down)
				failed.click(button("Try again")).expectExact(RefreshSlo)
				failed.resolve(RefreshSlo, Component.noop)
				const gone = yield* failing({ ...down, code: SLO_NOT_FOUND_CODE })
				gone.expect(text("SLO not found")).toExist()
				gone.expect(button("Try again")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined())

it("leaving asks only while the form differs from the one it opened with", () =>
	expect(
		run(
			Effect.gen(function* () {
				const name = HtmlLocator.role("textbox", { name: "Name" })
				const s = yield* given()
				expect(s.subscriptions).toContain("blocking:false")
				s.type(name, "Checkout API")
				expect(s.subscriptions).toContain("blocking:true")
				s.type(name, "")
				expect(s.subscriptions).toContain("blocking:false")
			}),
		),
	).resolves.toBeUndefined())
