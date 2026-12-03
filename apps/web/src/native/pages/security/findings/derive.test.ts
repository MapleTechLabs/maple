import { UserId } from "@maple/primitives"
import { describe, expect, test } from "vitest"
import { dayToMs, dueRelative, ownerLabel, rowTicketOf } from "./derive"

describe("dayToMs", () => {
	test("a hand-set due day stays due, not overdue, until it ends", () => {
		const due = dayToMs("2026-12-01")
		expect(due).not.toBeNull()
		const noon = Date.parse("2026-12-01T12:00:00Z")
		expect(dueRelative(due ?? 0, noon)).toBe("Due today")
		const nextMorning = Date.parse("2026-12-02T08:00:00Z")
		expect(dueRelative(due ?? 0, nextMorning)).toBe("1d overdue")
	})

	test("refuses a value that is not a day", () => {
		expect(dayToMs("")).toBeNull()
		expect(dayToMs("2026-13-45")).toBeNull()
	})
})

describe("ownerLabel", () => {
	const owners = [{ userId: UserId.make("user_a"), name: "Ada", email: "ada@example.com" }]

	test("does not call an owner a former member before the member list loads", () => {
		expect(ownerLabel("user_a", null)).toBe("Assigned")
	})

	test("names a member, and calls someone missing from a loaded list a former member", () => {
		expect(ownerLabel("user_a", owners)).toBe("Ada")
		expect(ownerLabel("user_gone", owners)).toBe("Former member")
	})
})

describe("rowTicketOf", () => {
	const entry = { source: "cloud", findingKey: "k", ticket: null } as const
	const ticket = {
		provider: "linear",
		identifier: "SEC-13",
		url: "https://linear.app/x",
		state: "Todo",
	} as const

	test("an issue filed on this page shows until the list reads it back; an unlink hides the list's", () => {
		expect(rowTicketOf(entry, { tickets: { "cloud:k": ticket } })).toEqual(ticket)
		expect(rowTicketOf({ ...entry, ticket }, { tickets: { "cloud:k": null } })).toBeNull()
		expect(rowTicketOf({ ...entry, ticket }, { tickets: {} })).toEqual(ticket)
	})
})
