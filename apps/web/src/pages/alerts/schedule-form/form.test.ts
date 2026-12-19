import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { checkoutSchedule, ONCALL_NOW } from "../model/shared/oncall-test-fixtures"
import { formFromSchedule, localInputMs, payloadOf } from "../model/shared/schedule-draft"

import { editLayer } from "./edit"

const SAVED = checkoutSchedule(ONCALL_NOW)

describe("schedule form draft", () => {
	it("a start reads on the schedule's wall clock, across a DST change", () => {
		expect(localInputMs("2026-10-25T09:00", "Europe/Berlin")).toEqual(
			Option.some(Date.parse("2026-10-25T08:00:00.000Z")),
		)
		expect(localInputMs("2026-10-24T09:00", "Europe/Berlin")).toEqual(
			Option.some(Date.parse("2026-10-24T07:00:00.000Z")),
		)
		expect(localInputMs("tomorrow", "Europe/Berlin")).toEqual(Option.none())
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
})
