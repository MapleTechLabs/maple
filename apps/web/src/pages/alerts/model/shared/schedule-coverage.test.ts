import { onCallAt } from "@maple/alerting-core/oncall"
import { OnCallOverride, UserId } from "@maple/domain/http"
import { Array as Arr, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { emptyLayer, type Form, type LayerDraft } from "./schedule-draft"
import { draftConfigOf, draftCoverage, gapSummary, previewRange, type Interval } from "./schedule-coverage"

const HOUR = 3_600_000
const at = (iso: string) => Date.parse(iso)
const people = Schema.decodeUnknownSync(Schema.Array(UserId))
const decodeOverrides = Schema.decodeUnknownSync(Schema.Array(OnCallOverride))

const layer = (patch: Partial<LayerDraft>): LayerDraft => ({
	...emptyLayer(0, 0, at("2026-11-02T08:00:00Z"), "Europe/Berlin"),
	...patch,
})
const formOf = (layers: ReadonlyArray<LayerDraft>, timeZone = "Europe/Berlin"): Form => ({
	name: "Ops",
	description: "",
	timeZone,
	layers,
	nextKey: layers.length,
})

/** Every `stepMs` across the range, checks the preview's final lane against the server's `onCallAt`. */
const expectMatchesServer = (
	form: Form,
	overrides: ReadonlyArray<OnCallOverride>,
	range: Interval,
	stepMs: number,
) => {
	const config = Option.getOrThrow(draftConfigOf(form)).config
	const coverage = draftCoverage(form, overrides, range.startMs, range.endMs, range.startMs)
	const count = Math.floor((range.endMs - range.startMs) / stepMs)
	Arr.forEach(Arr.range(0, count - 1), (i) => {
		const ms = range.startMs + i * stepMs + 1
		const server = onCallAt(config, overrides, ms)
		const preview = Arr.findFirst(coverage.final, (s) => s.startMs <= ms && ms < s.endMs)
		const inGap = Arr.some(coverage.gaps, (g) => g.startMs <= ms && ms < g.endMs)
		expect(Option.getOrNull(Option.map(preview, (s) => s.userId))).toBe(
			server === null ? null : server.userId,
		)
		expect(inGap).toBe(server === null)
	})
}

describe("draftCoverage", () => {
	const range = { startMs: at("2026-11-09T00:00:00Z"), endMs: at("2026-11-23T00:00:00Z") }

	it("shows the window of an override whose assignee left as a gap, as paging reads it", () => {
		{
			// Weekdays only, with Eve covering a Saturday. Eve has since left the org.
			const form = formOf([
				layer({
					participants: people(["ana"]),
					rotation: "weekly",
					startsAt: "2026-11-02T09:00",
					restrictions: [
						{
							key: "r0",
							weekdays: ["mon", "tue", "wed", "thu", "fri"],
							startTime: "08:00",
							endTime: "20:00",
						},
					],
				}),
			])
			const overrides = decodeOverrides([
				{
					id: "0b7f6a3e-1c2d-4e5f-8a9b-1c2d3e4f5a61",
					userId: "eve",
					startsAt: at("2026-11-14T08:00:00Z"),
					endsAt: at("2026-11-14T16:00:00Z"),
					createdAt: 1,
				},
			])
			const saturdayNoon = at("2026-11-14T12:00:00Z")
			const covers = (isPresent?: (userId: UserId) => boolean) =>
				Arr.some(
					draftCoverage(form, overrides, range.startMs, range.endMs, range.startMs, isPresent)
						.final,
					(shift) => shift.startMs <= saturdayNoon && saturdayNoon < shift.endMs,
				)
			expect.soft(covers()).toBe(true)
			expect.soft(covers((userId) => userId !== "eve")).toBe(false)
		}
		{
			// hands off at local 09:00 across the October DST change
			const form = formOf([
				layer({
					participants: people(["ana", "ben"]),
					rotation: "daily",
					handoffTime: "09:00",
					startsAt: "2026-10-23T09:00",
				}),
			])
			const dst = { startMs: at("2026-10-22T22:00:00Z"), endMs: at("2026-10-28T23:00:00Z") }
			const coverage = draftCoverage(form, [], dst.startMs, dst.endMs, dst.startMs)
			const sunday = Arr.findFirst(coverage.final, (s) => s.startMs === at("2026-10-25T07:00:00Z"))
			// Sat 09:00 CEST (07:00Z) to Sun 09:00 CET (08:00Z) is 25 hours.
			const saturday = Arr.findFirst(coverage.final, (s) => s.startMs === at("2026-10-24T07:00:00Z"))
			expect.soft(Option.map(saturday, (s) => s.endMs - s.startMs)).toEqual(Option.some(25 * HOUR))
			expect.soft(Option.isNone(sunday)).toBe(true)
			expectMatchesServer(form, [], dst, HOUR / 4)
		}
	})
})

describe("previewRange", () => {
	it("spans whole local days, so a DST week is an hour longer", () => {
		const week = previewRange(at("2026-10-21T10:00:00Z"), "Europe/Berlin", 0, 7)
		expect(week.startMs).toBe(at("2026-10-20T22:00:00Z"))
		expect(week.endMs - week.startMs).toBe(7 * 24 * HOUR + HOUR)
	})
})

describe("gapSummary", () => {
	it("names the range drawn, not a count of days: from now, a 14-day range ends short of 14 days", () => {
		const nowMs = at("2026-11-10T10:30:00Z")
		const range = previewRange(nowMs, "Europe/Berlin", 0, 14)
		const today = { timeZone: "Europe/Berlin", checkedFromMs: nowMs, checkedToMs: range.endMs }
		// What is counted stops at the range's last midnight, 11.5 hours before 14 days from now.
		expect(range.endMs - nowMs).toBe(14 * 24 * HOUR - 11.5 * HOUR)
		const late = { startMs: range.endMs - 2 * HOUR, endMs: range.endMs - HOUR }
		expect(gapSummary([late], today)).toBe("1 gap in this period, longest 1h (Mon 23 Nov 22:00 to 23:00)")
		expect(gapSummary([], today)).toBe("Covered in this period")
	})
})
