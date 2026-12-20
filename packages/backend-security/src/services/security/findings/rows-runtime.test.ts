import { DateTime } from "effect"
import { describe, expect, it } from "vitest"
import { type RuntimeEntry, runtimeArea } from "./rows"

const lastSeen = DateTime.makeUnsafe("2026-12-20T12:00:00Z")

const untrackedEntry = (service: string, environment: string, runtimeName = "workerd"): RuntimeEntry => ({
	row: {
		service,
		environment,
		runtimeName,
		runtimeVersion: "",
		executableName: "",
		sdkLanguage: "js",
		sdkName: "@maple-dev/effect-sdk",
		sdkVersion: "0.9.0",
		spans: 100,
		lastSeen,
	},
	posture: { status: "untracked" },
	advisories: undefined,
	advisoryKey: undefined,
})

describe("runtimeArea", () => {
	it("deduplicates repeated not-judged entries across environments", () => {
		const result = runtimeArea({
			_tag: "read",
			entries: [
				untrackedEntry("alerting", "production"),
				untrackedEntry("alerting", "pr-3561"),
				untrackedEntry("alerting", "pr-3572"),
				untrackedEntry("maple-api", "production"),
				untrackedEntry("maple-api", "pr-3572"),
			],
			skipped: [],
		})

		expect(result.summary).toBe(
			"2 services report a runtime; 0 on a version with known CVEs, past end of life or behind its line's latest patch. Not judged: alerting (workerd: no version to check), maple-api (workerd: no version to check).",
		)
	})
})
