import { describe, expect, it } from "vitest"
import { diagnoseScrapeError } from "./scrape-error-diagnosis"

describe("diagnoseScrapeError", () => {
	it("blames the plan's limit, not the target, when Maple refuses the metrics", () => {
		const diagnosis = diagnoseScrapeError(
			'target "node" (metrics.example.com:9100) ingest gateway rejected metrics: billing limit reached (HTTP 402): over limit',
			"prometheus",
		)
		expect(diagnosis?.title).toBe("Plan limit reached")
		expect(diagnosis?.summary).toContain("The target answered")
	})

	it("does not call Maple's own failures the target's", () => {
		for (const message of [
			"ingest gateway returned HTTP 503: unavailable",
			"ingest gateway returned HTTP 401: invalid key",
			"ingest gateway unreachable: The operation was aborted",
		])
			expect(diagnoseScrapeError(message, "prometheus")?.title).toBe(
				"Maple could not store the metrics",
			)
	})

	it("keeps the target's own statuses, with or without the scraper's prefix", () => {
		for (const prefix of ["", 'target "node (eu)" (metrics.example.com) ', "[branch:main] "]) {
			expect(diagnoseScrapeError(`${prefix}target returned HTTP 401`, "prometheus")?.title).toBe(
				"Authentication rejected",
			)
			expect(diagnoseScrapeError(`${prefix}no samples`, "prometheus")?.summary).toBe("no samples")
		}
	})
})
