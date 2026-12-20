import { describe, expect, it } from "vitest"
import { formatLe, seriesLabels, seriesMatchesAll, type StoredSeries } from "./labels"

const row = (overrides: Partial<StoredSeries> = {}): StoredSeries => ({
	promName: "http_server_request_duration_seconds_bucket",
	serviceName: "checkout",
	attributes: { "http.request.method": "GET", "http.response.status_code": "200" },
	resourceAttributes: {
		"service.name": "checkout",
		"service.namespace": "shop",
		"service.instance.id": "pod-1",
		"host.name": "node-a",
		"maple.org_id": "org_1",
		"telemetry.sdk.name": "opentelemetry",
		"process.command_line": "node server.js",
	},
	le: 0.5,
	...overrides,
})

describe("formatLe", () => {
	it("formats bounds as Prometheus 3 does", () => {
		expect(formatLe(Infinity)).toBe("+Inf")
		expect(formatLe(0.5)).toBe("0.5")
		expect(formatLe(1)).toBe("1.0")
		expect(formatLe(100000)).toBe("100000.0")
		expect(formatLe(1e6)).toBe("1e+06")
		expect(formatLe(0.00001)).toBe("1e-05")
		expect(formatLe(0.0001)).toBe("0.0001")
	})
})

describe("seriesLabels", () => {
	it("never promotes bookkeeping resource attributes", () => {
		const labels = seriesLabels(row())
		expect(labels).not.toHaveProperty("maple_org_id")
		expect(labels).not.toHaveProperty("telemetry_sdk_name")
		expect(labels).not.toHaveProperty("process_command_line")
	})
})

describe("the service_name matcher alias", () => {
	const eq = (value: string) => [{ name: "service_name", op: "=" as const, value }]

	it("matches the service, without the namespace job carries, and never becomes a label", () => {
		const series = row()
		const labels = seriesLabels(series)
		expect.soft(labels.service_name).toBeUndefined()
		expect.soft(seriesMatchesAll(series, labels, eq("checkout"))).toBe(true)
		expect.soft(seriesMatchesAll(series, labels, eq("shop/checkout"))).toBe(false)

		// falls back to the ServiceName column, and a real service_name attribute wins
		const bare = row({ resourceAttributes: {} })
		expect.soft(seriesMatchesAll(bare, seriesLabels(bare), eq("checkout"))).toBe(true)
		const own = row({ attributes: { service_name: "billing" } })
		expect.soft(seriesMatchesAll(own, seriesLabels(own), eq("billing"))).toBe(true)
		expect.soft(seriesMatchesAll(own, seriesLabels(own), eq("checkout"))).toBe(false)
	})
})
