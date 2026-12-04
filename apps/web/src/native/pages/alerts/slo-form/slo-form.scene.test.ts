// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Select, SelectEvents } from "@maple/views/kit/Select"
import { SloPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { sloHref } from "../../../model/alerts/shared/slo-commands"
import { checkoutSlo, searchSlo } from "../../../model/alerts/shared/slo-test-fixtures"
import { DESTINATION_ID, destinationRow, ORG } from "../../../model/kit/alert-test-rows"
import { Navigate } from "../../../app-requests"
import { sloFormFixtureProps } from "./fixtures"
import { SaveSlo, SloFormMessage, TrackSloCreated } from "./messages"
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

describe("SLO form", () => {
	it("a new SLO lists what is missing and cannot be created", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(HtmlLocator.role("heading", { name: "New SLO" })).toExist()
					s.expect(text("Name the SLO.")).toExist()
					s.expect(text("Pick a service.")).toExist()
					s.expect(button("Create SLO")).toBeDisabled()
					// The save bar spells out every reason saving is blocked, not a cut-off line.
					s.expect(Locator.attr("aria-label", "Fix before saving")).toHaveText(
						"Fix before saving: Name the SLO. Pick a service.",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a custom target outside 50% to 99.999% blocks saving until it is in range", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* named
					s.click(button("Custom"))
					s.type(CUSTOM_TARGET, "99.9999")
					s.expect(text("Set a target between 50% and 99.999%.")).toExist()
					s.expect(button("Create SLO")).toBeDisabled()
					s.type(CUSTOM_TARGET, "99.8")
					s.expect(text("Ready to save")).toExist()
					s.expect(button("Create SLO")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the target's hint says what budget it leaves over the window", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* named
					s.expect(
						text(
							"An error budget of 0.1% of events, about 43 minutes of full outage over 30 days.",
						),
					).toExist()
					s.click(button("99.99%"))
					s.click(button("7 days"))
					s.expect(
						text(
							"An error budget of 0.01% of events, about 1 minute of full outage over 7 days.",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("latency picks a threshold off the ladder the rollups count", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* named
					s.expect(HtmlLocator.role("group", { name: "Latency threshold" })).toBeAbsent()
					s.click(button("Latency"))
					s.expect(button("50 ms")).toExist()
					s.expect(button("10 s")).toExist()
					s.click(button("1 s"))
					s.expect(text("Good events are entry-point spans faster than 1 s.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Create sends the SLO as the API takes it, tracks it and opens the new SLO", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* named
					s.type(
						HtmlLocator.role("textbox", { name: "Environments" }),
						"production, staging, production",
					)
					s.childEmit(Menu, CRITICAL_MENU_ID, MenuEvents.SelectedItem({ value: DESTINATION_ID }))
					s.click(button("Create SLO")).expectExact(SaveSlo)
					expect(s.pending[0]?.command.args).toMatchObject({
						editingId: null,
						payload: {
							name: "Checkout API",
							service_name: "checkout",
							environments: ["production", "staging"],
							sli: { type: "availability" },
							target_percent: 99.9,
							window_days: 30,
							alerting: {
								enabled: true,
								critical_destination_ids: [DESTINATION_ID],
								warning_destination_ids: [],
							},
						},
					})
					const created = checkoutSlo()
					s.resolve(SaveSlo, SloFormMessage.SucceededSave({ slo: created }))
					s.expectExact(TrackSloCreated, Navigate)
					expect(s.pending[1]?.command.args).toEqual({
						url: sloHref(created.id),
						isReplace: true,
						toast: { type: "success", title: "SLO created", description: "" },
					})
					s.resolve(TrackSloCreated, Component.noop).resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the destinations a tier notifies are picked from the org's and can be removed", async () => {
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
	})

	it("turning alerting off hides the tiers' destinations", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* named
					s.expect(text("Pages when the budget burns at 14.4x over 1h and 5m.")).toExist()
					s.click(HtmlLocator.role("switch"))
					s.expect(text("Pages when the budget burns at 14.4x over 1h and 5m.")).toBeAbsent()
					s.expect(text("A tier needs at least 10 events to fire")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("destinations are picked per severity, and the warning line lists both of its tiers", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* named
					s.expect(
						text(
							"Opens a ticket when the budget burns at 6x over 6h and 30m, or at 3x over 24h and 2h. A critical incident notifies these too.",
						),
					).toExist()
					// One picker per severity: the slow tier shares the warning one.
					s.expect(button("Add destination")).toHaveCount(2)
					s.expect(
						text(
							"A tier needs at least 10 events to fire. A spent error budget opens a warning of its own.",
						),
					).toExist()
					s.expect(text("can burn at most")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a low target reads the burn its tiers really fire at, and says what capped them", async () => {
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
					s.expect(
						text("A target of 50% can burn at most 2x, so no tier fires above 1.6x."),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save stays on the form and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* named
					s.click(button("Create SLO")).expectExact(SaveSlo)
					// While the write runs the button is busy, so a second click starts nothing.
					s.keepPending(SaveSlo).expect(button("Create SLO")).toBeDisabled()
					s.resolve(
						SaveSlo,
						SloFormMessage.FailedSave({ failure: toLoadFailure(new Error("refused")) }),
					)
					// A failed save is not a creation: nothing is tracked, nothing navigates.
					expect(s.pending).toHaveLength(0)
					s.expect(text("Couldn't save the SLO")).toExist()
					s.expect(button("Create SLO")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("editing reads the SLO and fills the form from it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const slo = searchSlo({ target_percent: 99.7 })
					const s = yield* given(ENGINEER, { sloId: Schema.encodeSync(SloPublicId)(slo.id) }, slo)
					s.expect(HtmlLocator.role("heading", { name: "Edit SLO" })).toExist()
					s.expect(HtmlLocator.role("textbox", { name: "Name" })).toHaveValue("Search latency")
					s.expect(button("Latency")).toHaveAttribute("aria-pressed", "true")
					s.expect(button("500 ms")).toHaveAttribute("aria-pressed", "true")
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
	})

	it("a member is told which permission changes SLOs", async () => {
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
})
