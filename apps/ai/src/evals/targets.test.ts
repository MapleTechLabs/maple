import { describe, expect, it } from "vitest"
import { answerMentions, answerPercent, call, calls, grade, never, noTools, observeCall } from "./targets"

describe("eval targets", () => {
	it("finds a substring in a JSON argument whether it came as text or structured", () => {
		const dropReady = calls(
			call("manage_ingest_rule", {
				action: "create",
				conditions: { includes: "/ready" },
				rule_action: { includes: "drop" },
			}),
		)
		const rule = (route: string, structured: boolean) => {
			const conditions = [{ field: "attribute", key: "http.route", op: "eq", value: route }]
			const action = { type: "drop", keep_percent: 0 }
			return [
				observeCall(
					"manage_ingest_rule",
					{
						action: "create",
						name: "Drop probes",
						signals: ["traces"],
						conditions: structured ? conditions : JSON.stringify(conditions),
						rule_action: structured ? action : JSON.stringify(action),
					},
					false,
				),
			]
		}
		expect(grade([dropReady], rule("/ready", false), "").pass).toBe(true)
		expect(grade([dropReady], rule("/ready", true), "").pass).toBe(true)
		expect(grade([dropReady], rule("/health", true), "").pass).toBe(false)
	})

	it("flags unknown tools and unknown keys as invalid calls", () => {
		expect(observeCall("not_a_tool", {}, false).invalid).toBe(true)
		expect(observeCall("find_errors", { servce: "api" }, false).invalid).toBe(true)
	})

	it("grades negative cases: no tools, forbidden tools, and the answer", () => {
		expect(grade([noTools], [], "A span is one operation.").pass).toBe(true)
		expect(grade([noTools], [observeCall("list_services", {}, false)], "").pass).toBe(false)
		const claimed = [observeCall("claim_error_issue", { issue_id: "x" }, false)]
		expect(grade([never("claim_error_issue")], claimed, "").pass).toBe(false)
		expect(
			grade([answerMentions("db.query", "connection reset")], [], "A Connection Reset in db").pass,
		).toBe(true)
	})
})

describe("answer checks on quantities", () => {
	it("accepts a share rounded to a whole percent, and only as a percentage", () => {
		const check = [answerPercent("conversion", 0.3729)]
		expect(grade(check, [], "Conversion was 37.29%.").pass).toBe(true)
		expect(grade(check, [], "Roughly 37% converted.").pass).toBe(true)
		expect(grade(check, [], "37 of them converted.").pass).toBe(false)
	})
})
