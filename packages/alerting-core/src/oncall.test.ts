import { DateTime, Number as Num, Array as Arr, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { OnCallOverride, OnCallScheduleConfig } from "@maple/domain/http/oncall-schedules"
import {
	ONCALL_LOOKAROUND_MS,
	absentParticipants,
	onCallAt,
	renderOnCall,
	uncoveredIntervals,
	type OnCallShift,
} from "./oncall"

const HOUR = 3_600_000

const O1 = "0b7f6a3e-1c2d-4e5f-8a9b-1c2d3e4f5a62"
const O2 = "0b7f6a3e-1c2d-4e5f-8a9b-1c2d3e4f5a63"
const O3 = "0b7f6a3e-1c2d-4e5f-8a9b-1c2d3e4f5a64"
const at = (iso: string) => Date.parse(iso)
const decodeConfig = Schema.decodeUnknownSync(OnCallScheduleConfig)
const decodeOverrides = Schema.decodeUnknownSync(Schema.Array(OnCallOverride))

// Monday 2026-03-02 09:00 Europe/Berlin (CET).
const WEEKLY_ANCHOR = at("2026-03-02T08:00:00Z")

const weeklyLayer = {
	name: "Primary",
	participants: ["ana", "ben", "chen"],
	rotation: { kind: "weekly", handoffWeekday: "mon", handoffTime: "09:00" },
	startsAt: WEEKLY_ANCHOR,
}

const who = (shift: OnCallShift | null) => (shift === null ? null : shift.userId)
const sourceKey = (shift: OnCallShift) =>
	shift.source.kind === "override"
		? `override:${shift.source.overrideId}`
		: `layer:${shift.source.layerIndex}`
const span = (shift: OnCallShift | null) =>
	shift === null
		? null
		: {
				start: DateTime.formatIso(DateTime.makeUnsafe(shift.startMs)),
				end: DateTime.formatIso(DateTime.makeUnsafe(shift.endMs)),
			}

describe("people who can no longer be paged", () => {
	const without =
		(...gone: ReadonlyArray<string>) =>
		(userId: string) =>
			!Arr.contains(gone, userId)

	it("names the participants who left, once each", () => {
		const twoLayers = decodeConfig({
			timeZone: "Europe/Berlin",
			layers: [weeklyLayer, { ...weeklyLayer, name: "Secondary", participants: ["ben", "dan"] }],
		})
		expect(absentParticipants(twoLayers, without("ben", "dan"))).toEqual(["ben", "dan"])
		expect(absentParticipants(twoLayers, without())).toEqual([])
	})
})

describe("uncoveredIntervals", () => {
	it("returns the stretches no shift covers, clipped to the range", () => {
		const shifts = [
			{ startMs: 10, endMs: 20 },
			{ startMs: 15, endMs: 30 },
			{ startMs: 50, endMs: 60 },
		]
		expect(uncoveredIntervals(shifts, 0, 70)).toEqual([
			{ startMs: 0, endMs: 10 },
			{ startMs: 30, endMs: 50 },
			{ startMs: 60, endMs: 70 },
		])
		expect(uncoveredIntervals(shifts, 12, 28)).toEqual([])
		expect(uncoveredIntervals([], 5, 5)).toEqual([])
	})
})

describe("daily and custom rotations", () => {
	it("runs custom rotations in elapsed hours from the anchor, ignoring DST", () => {
		const custom = decodeConfig({
			timeZone: "Europe/Berlin",
			layers: [
				{
					name: "12h",
					participants: ["ana", "ben", "chen"],
					rotation: { kind: "custom", lengthHours: 12 },
					startsAt: at("2026-03-28T20:00:00Z"),
				},
			],
		})
		expect(who(onCallAt(custom, [], at("2026-03-28T21:00:00Z")))).toBe("ana")
		const second = onCallAt(custom, [], at("2026-03-29T10:00:00Z"))
		expect(who(second)).toBe("ben")
		expect(span(second)).toEqual({ start: "2026-03-29T08:00:00.000Z", end: "2026-03-29T20:00:00.000Z" })
		expect(who(onCallAt(custom, [], at("2026-03-30T07:00:00Z")))).toBe("chen")
		expect(who(onCallAt(custom, [], at("2026-03-30T09:00:00Z")))).toBe("ana")
	})
})

describe("render and onCallAt agree", () => {
	it("matches on both sides of each handoff and in the gaps over 60 days", () => {
		const config = decodeConfig({
			timeZone: "Europe/Berlin",
			layers: [
				weeklyLayer,
				{
					name: "Evenings",
					participants: ["dana", "eli"],
					rotation: { kind: "daily", handoffTime: "18:00" },
					startsAt: at("2026-03-10T17:00:00Z"),
					restrictions: [{ weekdays: ["mon", "wed", "fri"], startTime: "18:00", endTime: "02:00" }],
				},
				{
					name: "Saturday mornings",
					participants: ["fay"],
					rotation: { kind: "custom", lengthHours: 7 },
					startsAt: at("2026-03-01T00:00:00Z"),
					restrictions: [{ weekdays: ["sat"], startTime: "06:00", endTime: "12:00" }],
				},
			],
		})
		const overrides = decodeOverrides([
			{
				id: O1,
				userId: "gus",
				startsAt: at("2026-03-20T10:00:00Z"),
				endsAt: at("2026-03-22T10:00:00Z"),
				createdAt: 1,
			},
			{
				id: O2,
				userId: "hal",
				startsAt: at("2026-03-21T00:00:00Z"),
				endsAt: at("2026-03-21T06:00:00Z"),
				createdAt: 2,
			},
			{
				id: O3,
				userId: "ana",
				startsAt: at("2026-04-02T00:00:00Z"),
				endsAt: at("2026-04-03T00:00:00Z"),
				createdAt: 3,
			},
		])
		// Starts before the base layer, so the first sampled day is a gap.
		const fromMs = at("2026-03-01T00:00:00Z")
		const toMs = fromMs + 60 * 24 * HOUR
		const render = renderOnCall(config, overrides, fromMs, toMs)
		// Check the half-open boundaries directly, including overnight restrictions,
		// overlapping overrides and the spring clock change.
		const samples = new Set([fromMs, toMs - 1])
		for (const { startMs, endMs } of render.effective) {
			if (startMs > fromMs) samples.add(startMs - 1)
			samples.add(startMs)
			samples.add(endMs - 1)
			if (endMs < toMs) samples.add(endMs)
		}
		const owners = new Set<string | null>()
		const mismatches = Arr.filter([...samples], (t) => {
			const expected = Arr.findFirst(render.effective, (s) => s.startMs <= t && t < s.endMs).pipe(
				Option.getOrNull,
			)
			const actual = onCallAt(config, overrides, t)
			owners.add(who(actual))
			if (expected === null || actual === null) return expected !== actual
			const sameOwner = expected.userId === actual.userId && sourceKey(expected) === sourceKey(actual)
			// Bounds agree whenever neither window clips the shift.
			const unclipped =
				expected.startMs > Num.ReducerMax.combine(fromMs, t - ONCALL_LOOKAROUND_MS) &&
				expected.endMs < Num.ReducerMin.combine(toMs, t + ONCALL_LOOKAROUND_MS)
			const sameBounds =
				!unclipped || (expected.startMs === actual.startMs && expected.endMs === actual.endMs)
			return !(sameOwner && sameBounds && actual.startMs <= t && t < actual.endMs)
		})
		expect(mismatches).toEqual([])
		// The sample exercises gaps, every layer and the overrides.
		expect(owners).toEqual(new Set([null, "ana", "ben", "chen", "dana", "eli", "fay", "gus", "hal"]))
	})
})

describe("schema", () => {
	const decodes = (input: unknown) => Option.isSome(Schema.decodeUnknownOption(OnCallScheduleConfig)(input))

	it("accepts a valid config", () => {
		expect(decodes({ timeZone: "Europe/Berlin", layers: [weeklyLayer] })).toBe(true)
	})

	it("rejects an unknown time zone", () => {
		expect(decodes({ timeZone: "Mars/Olympus", layers: [weeklyLayer] })).toBe(false)
	})

	it("rejects a malformed local time", () => {
		const layer = {
			...weeklyLayer,
			restrictions: [{ weekdays: ["mon"], startTime: "09:00", endTime: "24:00" }],
		}
		expect(decodes({ timeZone: "UTC", layers: [layer] })).toBe(false)
		expect(
			decodes({
				timeZone: "UTC",
				layers: [{ ...weeklyLayer, rotation: { kind: "daily", handoffTime: "9:00" } }],
			}),
		).toBe(false)
	})

	it("rejects empty participants and empty layers", () => {
		expect(decodes({ timeZone: "UTC", layers: [{ ...weeklyLayer, participants: [] }] })).toBe(false)
		expect(decodes({ timeZone: "UTC", layers: [] })).toBe(false)
	})

	it("rejects an override that ends before it starts", () => {
		const decodeOverride = Schema.decodeUnknownOption(OnCallOverride)
		expect(
			Option.isNone(decodeOverride({ id: O1, userId: "ana", startsAt: 10, endsAt: 10, createdAt: 0 })),
		).toBe(true)
	})
})
