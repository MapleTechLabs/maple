import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { sanitizeSelfTelemetryUrl } from "./telemetry-url"

describe("sanitizeSelfTelemetryUrl", () => {
	it("keeps named sub-pages literal, so navigation events record the real page", () => {
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/alerts/on-call")).toBe(
			"https://app.maple.dev/alerts/on-call",
		)
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/settings/billing?tab=x")).toBe(
			"https://app.maple.dev/settings/billing",
		)
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/security/findings")).toBe(
			"https://app.maple.dev/security/findings",
		)
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/infra/kubernetes")).toBe(
			"https://app.maple.dev/infra/kubernetes",
		)
		expect(
			sanitizeSelfTelemetryUrl("https://app.maple.dev/infra/kubernetes/workloads/deployment/api"),
		).toBe("https://app.maple.dev/infra/kubernetes/workloads/deployment/:id")
	})

	it("reads ids and names from customer telemetry as :id, and drops the query and fragment", () => {
		expect(
			sanitizeSelfTelemetryUrl(
				"https://app.maple.dev/services/demo-api?environments=%5B%22production%22%5D#x",
			),
		).toBe("https://app.maple.dev/services/:id")
		expect(
			sanitizeSelfTelemetryUrl("https://app.maple.dev/dashboards/0b9a4c1e-6f1d-4d6b-9a77-6f0a2f3c8d11"),
		).toBe("https://app.maple.dev/dashboards/:id")
		expect(
			sanitizeSelfTelemetryUrl("https://app.maple.dev/traces?whereClause=user.email%3Da%40b.c"),
		).toBe("https://app.maple.dev/traces")
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/")).toBe("https://app.maple.dev/")
	})

	it("matches routes with required query fields, without keeping the query", () => {
		expect(
			sanitizeSelfTelemetryUrl("https://app.maple.dev/infra/railway/svc-api?environmentId=env-prod"),
		).toBe("https://app.maple.dev/infra/railway/:id")
	})

	it("reads a URL it already sanitized the same again, as the session SDK sanitizes twice", () => {
		const urls = [
			"https://app.maple.dev/infra/railway/svc-api?environmentId=env-prod",
			"https://app.maple.dev/services/demo-api?environments=%5B%22production%22%5D",
			"https://app.maple.dev/settings/billing",
			"https://app.maple.dev/nope/customer-secret",
		]
		Arr.forEach(urls, (url) => {
			const once = sanitizeSelfTelemetryUrl(url)
			expect(sanitizeSelfTelemetryUrl(once)).toBe(once)
		})
	})

	it("keeps only the first segment of a path no route reads", () => {
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/nope/customer-secret")).toBe(
			"https://app.maple.dev/nope/:path",
		)
		expect(sanitizeSelfTelemetryUrl("not a url")).toBe("[url]")
	})
})
