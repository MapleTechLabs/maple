import { describe, expect, it } from "vitest"
import { Array as Arr, Option } from "effect"
import {
	COMPLIANCE_CONTROLS,
	COMPLIANCE_FRAMEWORKS,
	COMPLIANCE_RULES,
	type ComplianceSignals,
	type FindingSignal,
	type PassedCheckSignal,
	cisRecommendationOf,
	controlKey,
	controlsOf,
	evaluateFramework,
	tallyOf,
} from "./index"

const NONE: ComplianceSignals = { findings: [], passedChecks: [], coverage: [] }

const finding = (
	overrides: Partial<FindingSignal> & Pick<FindingSignal, "source" | "type">,
): FindingSignal => ({
	id: `${overrides.source}-${overrides.type}`,
	title: overrides.type,
	severity: "high",
	securityControlId: null,
	relatedRequirements: [],
	link: { _tag: "devices" },
	...overrides,
})

const passed = (
	securityControlId: string,
	relatedRequirements: ReadonlyArray<string> = [],
): PassedCheckSignal => ({
	securityControlId,
	relatedRequirements,
	checks: 1,
})

const statusOf = (framework: "soc2" | "iso27001" | "cis_aws", id: string, signals: ComplianceSignals) =>
	Option.getOrUndefined(
		Arr.findFirst(evaluateFramework(framework, signals), (entry) => entry.control.id === id),
	)

describe("compliance catalog", () => {
	it("gives every control an id unique within its framework", () => {
		const keys = Arr.map(COMPLIANCE_CONTROLS, controlKey)
		expect(new Set(keys).size).toBe(keys.length)
	})

	it("only maps rules to controls that exist", () => {
		const keys = new Set(Arr.map(COMPLIANCE_CONTROLS, controlKey))
		const unknown = Arr.flatMap(COMPLIANCE_RULES, (rule) =>
			Arr.filter(rule.controls, (key) => !keys.has(key)),
		)
		expect(unknown).toEqual([])
	})

	it("gives every rule a unique id and at least one control", () => {
		const ids = Arr.map(COMPLIANCE_RULES, (rule) => rule.id)
		expect(new Set(ids).size).toBe(ids.length)
		expect(Arr.filter(COMPLIANCE_RULES, (rule) => rule.controls.length === 0)).toEqual([])
	})

	it("lists controls for every framework", () => {
		for (const framework of COMPLIANCE_FRAMEWORKS) {
			expect(controlsOf(framework.id).length).toBeGreaterThan(0)
		}
	})

	it("reads the CIS v3.0.0 recommendation out of a Security Hub requirement", () => {
		expect(cisRecommendationOf("CIS AWS Foundations Benchmark v3.0.0/1.4")).toBe("1.4")
		expect(cisRecommendationOf("CIS AWS Foundations Benchmark v1.2.0/1.12")).toBeUndefined()
		expect(cisRecommendationOf("NIST.800-53.r5 AC-2")).toBeUndefined()
	})
})

describe("evaluateFramework", () => {
	it("reports no evidence, or not covered, with no signals at all", () => {
		const tally = tallyOf(evaluateFramework("soc2", NONE))
		expect(tally.passing).toBe(0)
		expect(tally.failing).toBe(0)
		expect(statusOf("soc2", "CC7.1", NONE)?.status).toBe("no_evidence")
		expect(statusOf("soc2", "CC1.1", NONE)?.status).toBe("not_covered")
	})

	it("names the coverage that would add evidence", () => {
		expect(statusOf("soc2", "CC7.4", NONE)?.missing).toEqual(["alert_destinations"])
	})

	it("passes a control on coverage alone when nothing open maps to it", () => {
		const signals: ComplianceSignals = { ...NONE, coverage: ["dependency_scanning"] }
		const evaluation = statusOf("iso27001", "A.8.8", signals)
		expect(evaluation?.status).toBe("passing")
		expect(evaluation?.coverage).toEqual(["dependency_scanning"])
	})

	it("fails a control on an open finding, most severe first", () => {
		const signals: ComplianceSignals = {
			...NONE,
			coverage: ["dependency_scanning", "inspector_enabled"],
			findings: [
				finding({ source: "inspector", type: "CVE-2024-1", severity: "medium" }),
				finding({ source: "dependency", type: "GHSA-1", severity: "critical" }),
			],
		}
		const evaluation = statusOf("soc2", "CC7.1", signals)
		expect(evaluation?.status).toBe("failing")
		expect(Arr.map(evaluation?.failing ?? [], (entry) => entry.type)).toEqual(["GHSA-1", "CVE-2024-1"])
	})

	it("does not fail a control on an informational finding", () => {
		const signals: ComplianceSignals = {
			...NONE,
			coverage: ["guardduty_enabled"],
			findings: [finding({ source: "guardduty", type: "Recon:EC2/Portscan", severity: "info" })],
		}
		expect(statusOf("soc2", "CC7.2", signals)?.status).toBe("passing")
	})

	it("maps GuardDuty malware types to the malware controls and other types only to monitoring", () => {
		const malware: ComplianceSignals = {
			...NONE,
			findings: [finding({ source: "guardduty", type: "Backdoor:EC2/C&CActivity.B" })],
		}
		expect(statusOf("soc2", "CC6.8", malware)?.status).toBe("failing")
		expect(statusOf("iso27001", "A.8.7", malware)?.status).toBe("failing")
		const portscan: ComplianceSignals = {
			...NONE,
			findings: [finding({ source: "guardduty", type: "Recon:EC2/Portscan" })],
		}
		expect(statusOf("soc2", "CC6.8", portscan)?.status).toBe("no_evidence")
		expect(statusOf("soc2", "CC7.2", portscan)?.status).toBe("failing")
	})

	it("maps an SCC finding by class and by category", () => {
		const signals: ComplianceSignals = {
			...NONE,
			findings: [
				finding({ source: "security_command_center", type: "MISCONFIGURATION/OPEN_FIREWALL" }),
			],
		}
		expect(statusOf("iso27001", "A.8.20", signals)?.status).toBe("failing")
		expect(statusOf("iso27001", "A.8.9", signals)?.status).toBe("failing")
		expect(statusOf("iso27001", "A.8.12", signals)?.status).toBe("no_evidence")
	})

	it("maps Security Hub control results by control family", () => {
		const signals: ComplianceSignals = {
			...NONE,
			findings: [
				finding({
					source: "securityhub",
					type: "security-control/IAM.6",
					securityControlId: "IAM.6",
				}),
			],
			passedChecks: [passed("EC2.7")],
		}
		expect(statusOf("soc2", "CC6.1", signals)?.status).toBe("failing")
		const encryption = statusOf("iso27001", "A.8.24", signals)
		expect(encryption?.status).toBe("passing")
		expect(Arr.map(encryption?.passed ?? [], (check) => check.securityControlId)).toEqual(["EC2.7"])
	})

	it("reads CIS AWS straight from the requirements Security Hub reports", () => {
		const signals: ComplianceSignals = {
			...NONE,
			coverage: ["securityhub_enabled"],
			findings: [
				finding({
					source: "securityhub",
					type: "security-control/IAM.4",
					securityControlId: "IAM.4",
					relatedRequirements: ["CIS AWS Foundations Benchmark v3.0.0/1.4"],
				}),
			],
			passedChecks: [passed("IAM.9", ["CIS AWS Foundations Benchmark v3.0.0/1.5"])],
		}
		expect(statusOf("cis_aws", "1.4", signals)?.status).toBe("failing")
		expect(statusOf("cis_aws", "1.5", signals)?.status).toBe("passing")
		// Security Hub on, but no result for this recommendation: no evidence either way.
		expect(statusOf("cis_aws", "3.1", signals)?.status).toBe("no_evidence")
	})

	it("passes the CIS Access Analyzer recommendation once it is enabled", () => {
		const signals: ComplianceSignals = { ...NONE, coverage: ["access_analyzer_enabled"] }
		expect(statusOf("cis_aws", "1.20", signals)?.status).toBe("passing")
	})

	it("passes identity controls on enterprise SSO", () => {
		const signals: ComplianceSignals = { ...NONE, coverage: ["sso_configured"] }
		expect(statusOf("iso27001", "A.5.16", signals)?.status).toBe("passing")
		expect(statusOf("soc2", "CC6.2", signals)?.coverage).toEqual(["sso_configured"])
	})
})
