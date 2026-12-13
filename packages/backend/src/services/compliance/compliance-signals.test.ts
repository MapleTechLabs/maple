import { deviceDisplaySeverity } from "../security/findings/rows-stored"
import { describe, expect, it } from "vitest"
import { Array as Arr, Option, String as Str } from "effect"
import { evaluateFramework } from "@maple/domain/compliance"
import {
	cloudCoverage,
	complianceCsv,
	csvField,
	deviceVulnerabilitySeverity,
	exposureSignals,
	runtimeSignals,
} from "./compliance-signals"

describe("runtimeSignals", () => {
	it("keeps one signal per service and version past end of life", () => {
		const eol = {
			status: "end_of_life" as const,
			product: "nodejs" as const,
			version: "16.20.2",
			cycle: "16",
			eolFrom: "2023-09-11",
			latest: "16.20.2",
		}
		const signals = runtimeSignals([
			{ service: "checkout", runtimeName: "nodejs", posture: eol },
			{ service: "checkout", runtimeName: "nodejs", posture: eol },
			{ service: "api", runtimeName: "nodejs", posture: { ...eol, status: "supported" } },
		])
		expect(Arr.map(signals, (signal) => [signal.id, signal.severity, signal.link])).toEqual([
			["checkout/nodejs@16.20.2", "high", { _tag: "runtimes", service: "checkout" }],
		])
	})
})

describe("exposureSignals", () => {
	it("rates served secrets as critical and skips services that answer every path", () => {
		const signals = exposureSignals(
			[
				{ service: "api", path: "/.env", signature: "/.env", httpStatus: 200 },
				{ service: "spa", path: "/.git/config", signature: "/.git/", httpStatus: 200 },
			],
			new Set(["spa"]),
		)
		expect(Arr.map(signals, (signal) => [signal.id, signal.type, signal.severity])).toEqual([
			["api:/.env", "secrets", "critical"],
		])
	})
})

it.each([
	[null, null, "unknown", "medium"],
	[null, true, "high", "high"],
	[0, false, "informational", "low"],
	[4, false, "medium", "medium"],
	[5, false, "medium", "medium"],
	[5, true, "medium", "high"],
	[7, false, "high", "high"],
	[9, true, "critical", "critical"],
	[9.8, null, "critical", "critical"],
] as const)(
	"keeps display and compliance policies explicit for score %s and exploitation %s",
	(cvssScore, knownExploited, display, compliance) => {
		expect(deviceDisplaySeverity({ cvssScore, knownExploited })).toBe(display)
		expect(deviceVulnerabilitySeverity(cvssScore, knownExploited)).toBe(compliance)
	},
)

describe("cloudCoverage", () => {
	it("counts a feed enabled in any region, and nothing for CloudTrail or a denied feed", () => {
		expect(
			cloudCoverage([
				{ source: "guardduty", state: "not_enabled" },
				{ source: "guardduty", state: "enabled" },
				{ source: "inspector", state: "denied" },
				{ source: "cloudtrail", state: "enabled" },
			]),
		).toEqual(["guardduty_enabled"])
	})
})

describe("complianceCsv", () => {
	it("quotes fields with commas and neutralizes spreadsheet formulas", () => {
		expect(csvField("a, b")).toBe('"a, b"')
		expect(csvField('say "hi"')).toBe('"say ""hi"""')
		expect(csvField("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)")
	})

	it("writes a header and one row per control", () => {
		const none = { findings: [], failures: [], passedChecks: [], coverage: [], unavailable: [] }
		const csv = complianceCsv(
			"iso27001",
			evaluateFramework("iso27001", { ...none, coverage: ["sso_configured", "dependency_scanning"] }),
			[],
		)
		const lines = Str.split("\r\n")(Str.trimEnd(csv))
		expect(lines.length).toBe(1 + evaluateFramework("iso27001", none).length)
		expect(Option.getOrUndefined(Arr.findFirst(lines, Str.startsWith("ISO 27001,A.5.16,")))).toBe(
			"ISO 27001,A.5.16,Identity management,No evidence yet,0,Enterprise SSO is configured (supporting),,",
		)
	})

	it("names the sources not read, and counts open findings past the listed ones", () => {
		const signals = {
			findings: [],
			failures: [
				{
					source: "dependency" as const,
					type: null,
					severity: "low" as const,
					securityControlId: null,
					relatedRequirements: [],
					count: 3000,
				},
			],
			passedChecks: [],
			coverage: [],
			unavailable: ["devices" as const],
		}
		const csv = complianceCsv("iso27001", evaluateFramework("iso27001", signals), ["devices"])
		const lines = Str.split("\r\n")(Str.trimEnd(csv))
		expect(lines[0]).toBe("Unavailable sources: devices; their controls read unknown")
		expect(Option.getOrUndefined(Arr.findFirst(lines, Str.startsWith("ISO 27001,A.8.8,")))).toContain(
			",Failing,3000,",
		)
		expect(Option.getOrUndefined(Arr.findFirst(lines, Str.startsWith("ISO 27001,A.8.1,")))).toContain(
			",Unknown: a source could not be read,",
		)
	})
})
