import { V2UptimeMonitorUpdateParams } from "@maple/domain/http/v2"
import { Schema, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { formFromMonitor, formIssues, isPrivateHost, wirePayload } from "./form-derive"
import { heartbeatMonitor, httpMonitor } from "./test-monitors"
import { emptyForm, isSameMonitor } from "./form"

describe("isPrivateHost", () => {
	it("refuses private literals and internal names, not public names that start with a digit label", () => {
		expect(
			Arr.filter(["10.0.0.1", "127.0.0.1", "[::1]", "db.internal", "localhost"], isPrivateHost),
		).toHaveLength(5)
		expect(
			Arr.some(["10.example.com", "0.pool.ntp.org", "127.example.com", "93.184.216.34"], isPrivateHost),
		).toBe(false)
	})
})

describe("formIssues", () => {
	it("names a header line without a colon instead of saving the monitor without it", () => {
		const issues = formIssues(
			emptyForm({
				kind: "http",
				name: "api",
				url: "https://api.acme.dev/health",
				headers: "Accept: application/json\nX-Api-Key secret\n",
			}),
		)
		expect(issues).toEqual([
			"Header line 'X-Api-Key secret' needs a name and a colon, like Authorization: Bearer token.",
		])
	})
})

describe("formFromMonitor and wirePayload", () => {
	it("an untouched edit saves back the monitor it opened", () => {
		const decodeUpdate = Schema.decodeUnknownExit(V2UptimeMonitorUpdateParams)
		const full = httpMonitor({
			config: {
				type: "http",
				url: "https://api.acme.dev/orders",
				method: "POST",
				headers: { "content-type": "application/json", "x-team": "checkout" },
				body: '{"ping":true}',
				assertions: [
					{ type: "status", op: "is", value: "201" },
					{ type: "latency", under_ms: 800 },
					{ type: "body", op: "contains", value: "ok" },
					{ type: "json_path", path: "$.status", op: "equals", value: "ok" },
					{ type: "header", name: "content-type", op: "contains", value: "json" },
				],
				timeout_ms: 5000,
			},
			service_name: null,
			destination_ids: [],
		})
		Arr.forEach([httpMonitor(), full, heartbeatMonitor()], (monitor) => {
			const payload = wirePayload(formFromMonitor(monitor), true)
			expect(decodeUpdate(payload)._tag).toBe("Success")
			expect(payload).toMatchObject({
				name: monitor.name,
				config: monitor.config,
				service_name: monitor.service_name,
				destination_ids: monitor.destination_ids,
			})
		})
	})
})

it("a check added and removed again leaves the same monitor", () => {
	const form = emptyForm()
	expect(isSameMonitor(form, { ...form, nextAssertionId: 99 })).toBe(true)
	expect(isSameMonitor(form, { ...form, assertions: [] })).toBe(false)
})
