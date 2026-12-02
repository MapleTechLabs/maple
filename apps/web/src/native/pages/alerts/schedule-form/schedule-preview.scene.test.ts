// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	checkoutOverrides,
	checkoutSchedule,
	ONCALL_NOW,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { formFromSchedule } from "../../../../page/alerts/shared/schedule-draft"
import { FocusCoverageGap } from "../../../kit/CoveragePreview"
import { RefreshScheduleOverrides } from "../../../queries/oncall"
import { addRestriction, editLayer } from "./edit"
import { button, given, memberNameOf, NEW_FORM, run, text, withPeople } from "./scene"

const SAVED = checkoutSchedule(ONCALL_NOW)
const img = (name: string | RegExp) => HtmlLocator.role("img", { name })
const OVERRIDES_FAILURE = {
	_tag: "@maple/http/errors/AlertPersistenceError",
	type: "api_error",
	code: "persistence_error",
	title: "Couldn't read",
	message: "Couldn't read the overrides",
	retryable: false,
	recovery: "retry",
} as const

/** The saved checkout schedule cut down to one weeknights layer, so its days and weekends are gaps. */
const WEEKNIGHTS = (() => {
	const form = formFromSchedule(SAVED)
	return addRestriction({ ...form, layers: Arr.filter(form.layers, (layer) => layer.key === "l0") }, "l0")
})()
const STAFFED = withPeople(NEW_FORM, "l0", 0)

describe("schedule form coverage preview", () => {
	it("a layer with nobody in it leaves the period uncovered and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("Primary has no people, so it covers nothing.")).toExist()
					s.expect(text("Nobody is on call in this period")).toExist()
					s.expect(text("Add people to see shifts")).toExist()
					// One gap that is the whole range has no link of its own.
					s.expect(button(/^From /u)).toBeAbsent()
					s.expect(img("No one on call from Tue 10 Nov 11:30")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("adding a person covers the period, a restriction opens gaps, and a gap link focuses its bar", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: STAFFED })
					s.expect(text("Covered in this period")).toExist()
					// A new layer starts today at 09:00, which is not worth a note even after 09:00.
					s.expect(text("started before today")).toBeAbsent()
					s.expect(HtmlLocator.role("rowheader", { name: /Final schedule/u })).toExist()
					// Weeknights only (18:00 to 08:00): days and weekends are gaps.
					s.click(button("Add window"))
					s.expect(
						text("10 gaps in this period, longest 2d 10h (Sat 14 Nov 08:00 to Mon 16 Nov 18:00)"),
					).toExist()
					s.click(button("Sat 14 Nov 08:00 to Mon 16 Nov 18:00")).expectExact(FocusCoverageGap)
					expect(s.pending[0]?.command.args).toEqual({ scope: "schedule-preview", index: 4 })
					s.resolve(FocusCoverageGap, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a window with no days stops the layer previewing instead of reading as always active", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const nights = addRestriction(STAFFED, "l0")
					const noDays = editLayer(nights, "l0", (layer) => ({
						...layer,
						restrictions: Arr.map(layer.restrictions, (restriction) => ({
							...restriction,
							weekdays: [],
						})),
					}))
					const s = yield* given({ form: noDays })
					s.expect(text("Fix this layer to see shifts")).toExist()
					s.expect(text("Nobody is on call in this period")).toExist()
					s.expect(text("Covered in this period")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a new schedule started on an earlier day says the rotation is under way and who has it", async () => {
		// Two people, daily at 09:00 from Sun 8 Nov: by Tue 10 Nov 11:30 it is the first one's turn again.
		const early = editLayer(withPeople(NEW_FORM, "l0", 0, 1), "l0", (layer) => ({
			...layer,
			rotation: "daily",
			startsAt: "2026-11-08T09:00",
			startsAtMs: null,
		}))
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: early })
					s.expect(
						text(
							`Primary started before today, so the rotation is already under way: ${memberNameOf(0)} is on call now.`,
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
		// A saved schedule always started in the past: no note for it.
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: SAVED, overrides: [] })
					s.expect(text("started before today")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a draft has no past, and the range switch and week steps change what the preview covers", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: STAFFED })
					s.expect(button("Previous week")).toBeDisabled()
					s.click(button("1 week"))
					s.expect(text("Covered in this period")).toExist()
					s.expect(text("10 Nov to 16 Nov")).toExist()
					s.click(button("Next week"))
					s.expect(text("17 Nov to 23 Nov")).toExist()
					s.expect(button("Previous week")).toBeDisabled(false)
					s.click(button("Today"))
					s.expect(text("10 Nov to 16 Nov")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the clock moves the preview's now line while the editor stays open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: STAFFED })
					s.expect(text("Now, Tue 10 Nov, 11:30")).toExist()
					const later = yield* given({ form: STAFFED, model: { nowMs: ONCALL_NOW + 45 * 60_000 } })
					later.expect(text("Now, Tue 10 Nov, 12:15")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("until a saved schedule's overrides land the timeline is a skeleton and nothing is said about gaps", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: SAVED, form: WEEKNIGHTS })
					s.expect(text("Coverage preview")).toExist()
					s.expect(HtmlLocator.role("rowheader", { name: /Final schedule/u })).toBeAbsent()
					s.expect(text("gaps in this period")).toBeAbsent()
					s.expect(text("Covered in this period")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an override covering part of a gap fills it, as it does when paging", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						existing: SAVED,
						form: WEEKNIGHTS,
						overrides: checkoutOverrides(ONCALL_NOW),
					})
					s.expect(img("Override: Dana Kim, Fri 13 Nov, 12:00 to Sat 14 Nov, 12:00")).toExist()
					s.expect(button("Fri 13 Nov 08:00 to 12:00")).toExist()
					s.expect(button("Fri 13 Nov 08:00 to 18:00")).toBeAbsent()
					s.expect(
						text("10 gaps in this period, longest 2d 10h (Sat 21 Nov 08:00 to Mon 23 Nov 18:00)"),
					).toExist()
					s.expect(text("Overrides could not be loaded")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed overrides read previews without them, says so and offers another try", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						existing: SAVED,
						form: WEEKNIGHTS,
						overrides: OVERRIDES_FAILURE,
					})
					s.expect(text("Overrides could not be loaded, so gaps may be filled.")).toExist()
					s.expect(button("Fri 13 Nov 08:00 to 18:00")).toExist()
					s.expect(img(/^Override:/u)).toBeAbsent()
					s.click(button("Try again")).expectExact(RefreshScheduleOverrides)
					s.resolve(RefreshScheduleOverrides, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
