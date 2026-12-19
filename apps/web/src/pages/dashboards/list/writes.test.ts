import { Option } from "effect"
import { describe, expect, test } from "vitest"
import { DashboardConflictError } from "../model/kit/store"
import { importReportSummary } from "./view-body"
import { isRejected, refusalMessageOf } from "./writes"

// The v2 client fails with the decoded wire envelope; the collection wraps it in `cause` chains.
const envelope = (type: string) => ({
	error: {
		_tag: "DashboardConcurrencyError",
		type,
		code: "dashboard_concurrent_update",
		title: "Dashboard changed",
		message: "Someone else changed this dashboard",
		retryable: false,
		recovery: "refresh",
	},
})
const wrapped = (inner: unknown) => ({ message: "Update operation failed", cause: { cause: inner } })

test("isRejected", () => {
	// a refused write (invalid, missing, conflicting) leaves the store writable
	expect.soft(isRejected(envelope("conflict_error"))).toBe(true)
	expect.soft(isRejected(wrapped(envelope("invalid_request_error")))).toBe(true)
	expect.soft(isRejected(wrapped(envelope("not_found_error")))).toBe(true)

	// auth, outage and transport failures still lock the store
	expect.soft(isRejected(wrapped(envelope("authentication_error")))).toBe(false)
	expect.soft(isRejected(wrapped(envelope("api_error")))).toBe(false)
	expect.soft(isRejected(wrapped({ message: "Failed to fetch" }))).toBe(false)

	// a refusal's own message reaches the toast
	expect
		.soft(refusalMessageOf(wrapped(envelope("conflict_error"))))
		.toEqual(Option.some("Someone else changed this dashboard"))
	expect.soft(refusalMessageOf(wrapped({ message: "Failed to fetch" }))).toEqual(Option.none())

	// a save that still conflicts after its retry leaves the store writable
	const stale = new DashboardConflictError({
		message: "This dashboard changed before your edit was saved",
		rawId: "dash_1",
	})
	expect.soft(isRejected(stale)).toBe(true)
	expect.soft(isRejected(wrapped(stale))).toBe(true)
})

describe("importReportSummary", () => {
	test("counts converted panels and the notes the rest became", () => {
		expect(importReportSummary({ panels: 7, converted: 6 })).toBe(
			"6 of 7 panels converted. 1 panel Maple cannot run yet became a note that keeps its original queries.",
		)
		expect(importReportSummary({ panels: 5, converted: 3 })).toBe(
			"3 of 5 panels converted. 2 panels Maple cannot run yet became notes that keep the original queries.",
		)
		expect(importReportSummary({ panels: 2, converted: 2 })).toBe("2 of 2 panels converted.")
	})
})
