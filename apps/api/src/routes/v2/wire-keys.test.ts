import { describe, expect, it } from "vitest"
import { toCamelKeys, toSnakeKeys } from "./wire-keys"

describe("v2 wire-keys", () => {
	it("converts camelCase DTO keys to snake_case and omits undefined optionals", () => {
		const mapped = toSnakeKeys({
			id: "st_1",
			serviceName: "api",
			scrapeIntervalSeconds: 30,
			lastScrapeError: null,
			optionalNote: undefined,
		})
		expect(mapped).toEqual({
			id: "st_1",
			service_name: "api",
			scrape_interval_seconds: 30,
			last_scrape_error: null,
		})
		expect("optional_note" in mapped).toBe(false)
	})

	it("converts snake_case wire payloads to camelCase and omits undefined optionals", () => {
		const mapped = toCamelKeys({
			name: "prod-metrics",
			include_branches: ["main"],
			scrape_interval_seconds: 60,
			auth_credentials: undefined,
		})
		expect(mapped).toEqual({
			name: "prod-metrics",
			includeBranches: ["main"],
			scrapeIntervalSeconds: 60,
		})
		expect("authCredentials" in mapped).toBe(false)
	})

	it("aligns runtime key conversion with declared CamelToSnake / SnakeToCamel edge cases", () => {
		const snaked: { readonly u_r_l: string; readonly version2: number } = toSnakeKeys({
			URL: "https://maple.dev",
			version2: 2,
		})
		expect(snaked).toEqual({ u_r_l: "https://maple.dev", version2: 2 })

		const cameled: { readonly version2: number } = toCamelKeys({ version_2: 2 })
		expect(cameled).toEqual({ version2: 2 })
	})
})
