import { Array as Arr, Option } from "effect"
import { expect, it } from "vitest"
import { checkoutSchedule, ONCALL_NOW } from "../model/shared/oncall-test-fixtures"
import {
	emptyRestriction,
	formFromSchedule,
	isSameSchedule,
	localInputMs,
	payloadOf,
} from "../model/shared/schedule-draft"

import { editLayer } from "./edit"

const SAVED = checkoutSchedule(ONCALL_NOW)

it("schedule form draft", () => {
	// a start reads on the schedule's wall clock, across a DST change
	expect
		.soft(localInputMs("2026-10-25T09:00", "Europe/Berlin"))
		.toEqual(Option.some(Date.parse("2026-10-25T08:00:00.000Z")))
	expect
		.soft(localInputMs("2026-10-24T09:00", "Europe/Berlin"))
		.toEqual(Option.some(Date.parse("2026-10-24T07:00:00.000Z")))
	expect.soft(localInputMs("tomorrow", "Europe/Berlin")).toEqual(Option.none())

	// an edit sends a layer's saved start back exactly, a repeated DST hour included, until its text changes
	const repeatedHour = "2026-10-25T01:30:15.000Z" // 02:30:15 CET, after Berlin fell back
	const form = formFromSchedule({
		...SAVED,
		layers: Arr.map(SAVED.layers, (layer, index) =>
			index === 0 ? { ...layer, starts_at: repeatedHour } : layer,
		),
	})
	const startOf = (draft: typeof form) =>
		Option.map(payloadOf(draft), (payload) => payload.layers[0].starts_at)
	expect.soft(startOf(form)).toEqual(Option.some(repeatedHour))
	const retyped = editLayer(form, "l0", (layer) => ({
		...layer,
		startsAt: "2026-10-26T09:00",
		startsAtMs: null,
	}))
	expect.soft(startOf(retyped)).toEqual(Option.some("2026-10-26T08:00:00.000Z"))
})

it("a row added and removed again leaves the same schedule", () => {
	const form = formFromSchedule(SAVED)
	expect(isSameSchedule(form, { ...form, nextKey: 99 })).toBe(true)
	expect(isSameSchedule(form, { ...form, layers: [] })).toBe(false)
})

it("a start typed back and a day ticked again leave the same schedule", () => {
	const form = formFromSchedule(SAVED)
	const layers = Arr.map(form.layers, (layer) => ({
		...layer,
		restrictions: [{ ...emptyRestriction(1), weekdays: ["mon", "tue"] as const }],
	}))
	const retyped = Arr.map(layers, (layer) => ({
		...layer,
		startsAtMs: null,
		restrictions: [{ ...emptyRestriction(1), weekdays: ["tue", "mon"] as const }],
	}))
	expect(isSameSchedule({ ...form, layers }, { ...form, layers: retyped })).toBe(true)
	const later = Arr.map(retyped, (layer) => ({ ...layer, startsAt: "2030-01-01T09:00" }))
	expect(isSameSchedule({ ...form, layers }, { ...form, layers: later })).toBe(false)
})
