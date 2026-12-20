import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { makeSelfTelemetryUrlSanitizer } from "./telemetry-url"

const sanitizeSelfTelemetryUrl = makeSelfTelemetryUrlSanitizer("https://app.maple.dev")

const UUID = "0b9a4c1e-6f1d-4d6b-9a77-6f0a2f3c8d11"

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
			`https://app.maple.dev/alerts/rules/${UUID}`,
			`https://app.maple.dev/alerts/${UUID}`,
			`https://app.maple.dev/anomalies/${UUID}`,
			`https://app.maple.dev/errors/issues/${UUID}`,
			`https://app.maple.dev/security/findings/${UUID}/fp-1`,
			`https://app.maple.dev/security/code/findings/${UUID}/fp-1`,
			`https://app.maple.dev/dashboards/${UUID}`,
		]
		Arr.forEach(urls, (url) => {
			const once = sanitizeSelfTelemetryUrl(url)
			expect(once).not.toContain(":path")
			expect(sanitizeSelfTelemetryUrl(once)).toBe(once)
		})
	})

	it("keeps only an id's place, never a path that only looks like a template", () => {
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/alerts/rules/:id/customer-secret")).toBe(
			"https://app.maple.dev/alerts/:path",
		)
	})

	it("never takes another path's cached template when two paths share a cache key", () => {
		// The two paths hash alike (Hash.string); the second must still read as its own route.
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/services/a176921")).toBe(
			"https://app.maple.dev/services/:id",
		)
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/dashboards/b10405")).toBe(
			"https://app.maple.dev/dashboards/:id",
		)
	})

	it("keeps only the first segment of another origin's path", () => {
		expect(sanitizeSelfTelemetryUrl("https://api.maple.dev/services/demo-api?x=1")).toBe(
			"https://api.maple.dev/services/:path",
		)
	})

	it("keeps only the first segment of a path no route reads", () => {
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/nope/customer-secret")).toBe(
			"https://app.maple.dev/nope/:path",
		)
		expect(sanitizeSelfTelemetryUrl("https://app.maple.dev/nope/:path")).toBe(
			"https://app.maple.dev/nope/:path",
		)
		const fallback = sanitizeSelfTelemetryUrl("https://app.maple.dev/services/customer/extra")
		expect(fallback).toBe("https://app.maple.dev/services/:path")
		expect(sanitizeSelfTelemetryUrl(fallback)).toBe(fallback)
		expect(sanitizeSelfTelemetryUrl("not a url")).toBe("[url]")
	})
})
