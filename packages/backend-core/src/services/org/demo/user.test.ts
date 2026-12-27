import { describe, expect, it } from "vitest"
import { fmtMetricTs } from "@maple/backend-core/warehouse/metric-rows"
import { Array as Arr } from "effect"
import { DEMO_GROUP_ID, DEMO_USER, generateDemoUserRows } from "./user"

describe("generateDemoUserRows", () => {
	const nowMs = 1_800_000_000_000
	const rows = generateDemoUserRows({ orgId: "org_test", hours: 1, nowMs })

	it("gives one user more requests, logs and events than the user page reads at once", () => {
		expect.soft(rows.traceRows.length).toBeGreaterThan(100)
		expect.soft(rows.logRows.length).toBeGreaterThan(200)
		expect.soft(rows.eventRows.length).toBeGreaterThan(200)
		for (const attributes of [
			...Arr.map(rows.traceRows, (row) => row.span_attributes),
			...Arr.map(rows.logRows, (row) => row.log_attributes),
		]) {
			expect(attributes["user.id"]).toBe(DEMO_USER.id)
		}
	})

	it("puts every event and session in the user's group, and every event in a seeded session", () => {
		const sessions = new Set(Arr.map(rows.sessionRows, (row) => row.session_id))
		for (const row of [...rows.sessionRows, ...rows.eventRows]) {
			expect(row).toMatchObject({ org_id: "org_test", user_id: DEMO_USER.id, group_id: DEMO_GROUP_ID })
			expect(sessions).toContain(row.session_id)
		}
	})

	it("links each session to its requests and ends it after its last activity", () => {
		for (const session of rows.sessionRows) {
			const traces = Arr.filter(
				rows.traceRows,
				(row) => row.span_attributes["session.id"] === session.session_id,
			)
			const events = Arr.filter(rows.eventRows, (row) => row.session_id === session.session_id)
			expect(traces.length).toBeGreaterThan(0)
			expect(session.trace_ids).toEqual(Arr.map(traces, (row) => row.trace_id))
			const activity = [
				...Arr.map(traces, (row) => row.start_time),
				...Arr.map(events, (row) => row.timestamp),
			]
			expect(Arr.every(activity, (at) => at >= session.start_time && at <= session.end_time)).toBe(true)
		}
	})

	it("has failed requests with an exception, and requests named only by their method", () => {
		const failed = Arr.filter(rows.traceRows, (row) => row.status_code === "Error")
		expect(failed.length).toBeGreaterThan(0)
		expect(Arr.every(failed, (row) => row.events_name[0] === "exception")).toBe(true)
		const unrouted = Arr.filter(rows.traceRows, (row) => row.span_name === "GET")
		expect(unrouted.length).toBeGreaterThan(0)
		expect(Arr.every(unrouted, (row) => row.span_attributes["http.route"] === undefined)).toBe(true)
	})

	it("keeps every row inside the seeded window", () => {
		const times = [
			...Arr.map(rows.traceRows, (row) => row.start_time),
			...Arr.map(rows.logRows, (row) => row.timestamp),
			...Arr.map(rows.eventRows, (row) => row.timestamp),
			...Arr.flatMap(rows.sessionRows, (row) => [row.start_time, row.end_time]),
		]
		expect(Arr.every(times, (time) => time >= fmtMetricTs(nowMs - 3_600_000))).toBe(true)
		expect(Arr.every(times, (time) => time <= fmtMetricTs(nowMs))).toBe(true)
	})
})
