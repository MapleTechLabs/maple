import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { icsText, renderOnCallCalendar } from "./oncall-ics"

const at = (iso: string) => Date.parse(iso)
const names = new Map([
	["user_ana", "Ana Alves"],
	["user_ben", "Ben Brook"],
])

const feed = (scheduleName = "API primary") =>
	renderOnCallCalendar({
		scheduleName,
		shifts: [
			{ userId: "user_ana", startMs: at("2026-11-09T08:00:00Z"), endMs: at("2026-11-16T08:00:00Z") },
			{ userId: "user_ben", startMs: at("2026-11-16T08:00:00Z"), endMs: at("2026-11-23T08:00:00Z") },
			{ userId: "user_gone", startMs: at("2026-11-23T08:00:00Z"), endMs: at("2026-11-30T08:00:00Z") },
		],
		nameOf: (userId) => names.get(userId) ?? null,
		uidOf: (shift) => `shift-${shift.startMs}`,
		nowMs: at("2026-11-10T12:00:00Z"),
	})

const lines = (body: string) => Str.split("\r\n")(body)
const valuesOf = (body: string, property: string) =>
	Arr.map(
		Arr.filter(lines(body), (line) => Str.startsWith(`${property}:`)(line)),
		(line) => Str.slice(property.length + 1)(line),
	)

describe("renderOnCallCalendar", () => {
	it("escapes a schedule name that holds calendar syntax", () => {
		const body = feed("Payments; cards, wallets\nEU")
		expect(valuesOf(body, "X-WR-CALNAME")).toEqual(["On call: Payments\\; cards\\, wallets\\nEU"])
	})
})

describe("iCalendar text", () => {
	it("escapes backslash, semicolon, comma and line breaks", () => {
		expect(icsText("a\\b;c,d\r\ne\nf")).toBe("a\\\\b\\;c\\,d\\ne\\nf")
	})
})
