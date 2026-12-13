import { DateTime, Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutSchedule, ONCALL_NOW } from "../model/shared/oncall-test-fixtures"
import {
	emptyForm,
	formFromSchedule,
	localInputMs,
	localInputOf,
	payloadOf,
} from "../model/shared/schedule-draft"
import { zoneItems } from "./def"
import { addRestriction, editLayer, editRestriction, swapIndex, withZone } from "./edit"
import { NEW_FORM, withPeople } from "./scene"

const SAVED = checkoutSchedule(ONCALL_NOW)

describe("schedule form draft", () => {
	it("a new schedule starts on the viewer's zone, today at 09:00, with one weekly layer", () => {
		const form = emptyForm("Europe/Berlin", ONCALL_NOW)
		expect(form.timeZone).toBe("Europe/Berlin")
		expect(Arr.map(form.layers, (layer) => [layer.startsAt, layer.rotation])).toEqual([
			["2026-11-10T09:00", "weekly"],
		])
	})

	it("an edited schedule saves back the layers it was read with", () => {
		const payload = payloadOf(formFromSchedule(SAVED))
		expect(Option.map(payload, (p) => p.layers)).toEqual(Option.some(SAVED.layers))
		expect(Option.map(payload, (p) => p.time_zone)).toEqual(Option.some("Europe/Berlin"))
	})

	it("a start reads on the schedule's wall clock, across a DST change", () => {
		expect(localInputMs("2026-10-25T09:00", "Europe/Berlin")).toEqual(
			Option.some(Date.parse("2026-10-25T08:00:00.000Z")),
		)
		expect(localInputMs("2026-10-24T09:00", "Europe/Berlin")).toEqual(
			Option.some(Date.parse("2026-10-24T07:00:00.000Z")),
		)
		expect(localInputMs("tomorrow", "Europe/Berlin")).toEqual(Option.none())
	})

	it("a start before 1970 is refused, as the API refuses it, and one before year 1000 keeps four digits", () => {
		expect(localInputMs("1969-12-31T23:00", "UTC")).toEqual(Option.none())
		expect(localInputMs("1970-01-01T00:00", "UTC")).toEqual(Option.some(0))
		expect(localInputOf(Date.UTC(999, 0, 2, 9, 0), "UTC")).toBe("0999-01-02T09:00")
	})

	it("an edit sends a layer's saved start back exactly, a repeated DST hour included, until its text changes", () => {
		const repeatedHour = "2026-10-25T01:30:15.000Z" // 02:30:15 CET, after Berlin fell back
		const form = formFromSchedule({
			...SAVED,
			layers: Arr.map(SAVED.layers, (layer, index) =>
				index === 0 ? { ...layer, starts_at: repeatedHour } : layer,
			),
		})
		const startOf = (draft: typeof form) =>
			Option.map(payloadOf(draft), (payload) => payload.layers[0].starts_at)
		expect(startOf(form)).toEqual(Option.some(repeatedHour))
		const retyped = editLayer(form, "l0", (layer) => ({
			...layer,
			startsAt: "2026-10-26T09:00",
			startsAtMs: null,
		}))
		expect(startOf(retyped)).toEqual(Option.some("2026-10-26T08:00:00.000Z"))
	})

	it("UTC can be picked although the browser's zone list leaves it out", () => {
		expect(zoneItems(["Europe/Berlin", "America/New_York"], "Europe/Berlin")).toEqual([
			"America/New_York",
			"Europe/Berlin",
			"UTC",
		])
	})

	it("a new zone keeps each layer's start on the wall clock shown, and saves it in that zone", () => {
		const form = formFromSchedule(SAVED)
		const shown = form.layers[0]?.startsAt ?? ""
		const moved = withZone(form, "America/New_York")
		expect(moved.layers[0]?.startsAt).toBe(shown)
		expect(Option.map(payloadOf(moved), (payload) => payload.layers[0].starts_at)).toEqual(
			Option.map(localInputMs(shown, "America/New_York"), (ms) =>
				DateTime.formatIso(DateTime.makeUnsafe(ms)),
			),
		)
	})

	it("a window whose From and To are the same time saves as a full day", () => {
		const form = editRestriction(
			addRestriction({ ...withPeople(NEW_FORM, "l0", 0), name: "Checkout primary" }, "l0"),
			"l0",
			"r1",
			(restriction) => ({ ...restriction, endTime: "18:00" }),
		)
		expect(
			Option.map(payloadOf(form), (payload) => payload.layers[0].restrictions?.[0]?.end_time),
		).toEqual(Option.some("18:00"))
	})

	it("moving an item past either end keeps the list as it is", () => {
		expect(swapIndex(["a", "b"], (item) => item === "a", "up")).toEqual(["a", "b"])
		expect(swapIndex(["a", "b"], (item) => item === "a", "down")).toEqual(["b", "a"])
	})
})
