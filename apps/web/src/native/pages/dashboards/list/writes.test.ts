import { Option } from "effect"
import { describe, expect, test } from "vitest"
import { DashboardConflictError } from "../../../../page/dashboards/kit/store"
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

describe("isRejected", () => {
	test("a refused write (invalid, missing, conflicting) leaves the store writable", () => {
		expect(isRejected(envelope("conflict_error"))).toBe(true)
		expect(isRejected(wrapped(envelope("invalid_request_error")))).toBe(true)
		expect(isRejected(wrapped(envelope("not_found_error")))).toBe(true)
	})

	test("auth, outage and transport failures still lock the store", () => {
		expect(isRejected(wrapped(envelope("authentication_error")))).toBe(false)
		expect(isRejected(wrapped(envelope("api_error")))).toBe(false)
		expect(isRejected(wrapped({ message: "Failed to fetch" }))).toBe(false)
	})

	test("a refusal's own message reaches the toast", () => {
		expect(refusalMessageOf(wrapped(envelope("conflict_error")))).toEqual(
			Option.some("Someone else changed this dashboard"),
		)
		expect(refusalMessageOf(wrapped({ message: "Failed to fetch" }))).toEqual(Option.none())
	})

	test("a save that still conflicts after its retry leaves the store writable", () => {
		const stale = new DashboardConflictError({
			message: "This dashboard changed before your edit was saved",
			rawId: "dash_1",
		})
		expect(isRejected(stale)).toBe(true)
		expect(isRejected(wrapped(stale))).toBe(true)
	})
})

describe("importReportSummary", () => {
	test("says a panel-less dashboard has nothing to convert, not 0 of 0", () => {
		expect(importReportSummary({ panels: 0, converted: 0 })).toBe(
			"The dashboard has no panels to convert.",
		)
	})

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
