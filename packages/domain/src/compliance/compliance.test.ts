import { describe, expect, it } from "vitest"
import { Array as Arr, Option } from "effect"
import {
	COMPLIANCE_RULES,
	type ComplianceSignals,
	type FindingSignal,
	type PassedCheckSignal,
	cisRecommendationOf,
	evaluateFramework,
	failureCountsOf,
} from "./index"

const NONE: ComplianceSignals = {
	findings: [],
	failures: [],
	passedChecks: [],
	coverage: [],
	unavailable: [],
}

/** Signals whose findings are read in full: the counts are the findings'. */
const withFindings = (
	signals: Omit<Partial<ComplianceSignals>, "failures"> & Pick<ComplianceSignals, "findings">,
): ComplianceSignals => ({ ...NONE, ...signals, failures: failureCountsOf(signals.findings) })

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
	it("gives every rule a unique id and at least one control", () => {
		const ids = Arr.map(COMPLIANCE_RULES, (rule) => rule.id)
		expect(new Set(ids).size).toBe(ids.length)
		expect(Arr.filter(COMPLIANCE_RULES, (rule) => rule.controls.length === 0)).toEqual([])
	})

	it("reads the CIS v3.0.0 recommendation out of a Security Hub requirement", () => {
		expect(cisRecommendationOf("CIS AWS Foundations Benchmark v3.0.0/1.4")).toBe("1.4")
		expect(cisRecommendationOf("CIS AWS Foundations Benchmark v1.2.0/1.12")).toBeUndefined()
		expect(cisRecommendationOf("NIST.800-53.r5 AC-2")).toBeUndefined()
	})
})

describe("evaluateFramework", () => {
	it("maps an SCC finding by class and by category", () => {
		const signals = withFindings({
			findings: [
				finding({ source: "security_command_center", type: "MISCONFIGURATION/OPEN_FIREWALL" }),
			],
		})
		expect(statusOf("iso27001", "A.8.20", signals)?.status).toBe("failing")
		expect(statusOf("iso27001", "A.8.9", signals)?.status).toBe("failing")
		expect(statusOf("iso27001", "A.8.12", signals)?.status).toBe("no_evidence")
	})

	it("maps Security Hub control results by control family", () => {
		const signals = withFindings({
			findings: [
				finding({
					source: "securityhub",
					type: "security-control/IAM.6",
					securityControlId: "IAM.6",
				}),
			],
			passedChecks: [passed("EC2.7")],
		})
		expect(statusOf("soc2", "CC6.1", signals)?.status).toBe("failing")
		const encryption = statusOf("iso27001", "A.8.24", signals)
		expect(encryption?.status).toBe("passing")
		expect(Arr.map(encryption?.passed ?? [], (check) => check.securityControlId)).toEqual(["EC2.7"])
	})

	it("reads at-rest encryption as access security and only TLS checks as data in transmission", () => {
		const atRest: ComplianceSignals = { ...NONE, passedChecks: [passed("EC2.7"), passed("RDS.3")] }
		expect(statusOf("soc2", "CC6.1", atRest)?.status).toBe("passing")
		expect(statusOf("soc2", "CC6.7", atRest)?.status).toBe("no_evidence")
		const transit: ComplianceSignals = { ...NONE, passedChecks: [passed("S3.5")] }
		expect(statusOf("soc2", "CC6.7", transit)?.status).toBe("passing")
	})

	it("reads KMS.1 and KMS.2 as IAM policy checks", () => {
		const signals = withFindings({
			findings: [
				finding({
					source: "securityhub",
					type: "security-control/KMS.1",
					securityControlId: "KMS.1",
				}),
			],
		})
		expect(statusOf("soc2", "CC6.3", signals)?.status).toBe("failing")
		expect(statusOf("iso27001", "A.5.15", signals)?.status).toBe("failing")
		expect(statusOf("soc2", "CC6.7", signals)?.status).toBe("no_evidence")
		expect(statusOf("iso27001", "A.8.24", signals)?.status).toBe("no_evidence")
	})

	it("reads CIS AWS straight from the requirements Security Hub reports", () => {
		const signals = withFindings({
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
		})
		expect(statusOf("cis_aws", "1.4", signals)?.status).toBe("failing")
		expect(statusOf("cis_aws", "1.5", signals)?.status).toBe("passing")
		// Security Hub on, but no result for this recommendation: no evidence either way.
		expect(statusOf("cis_aws", "3.1", signals)?.status).toBe("no_evidence")
	})

	it("passes the CIS Access Analyzer recommendation once it is enabled", () => {
		const signals: ComplianceSignals = { ...NONE, coverage: ["access_analyzer_enabled"] }
		expect(statusOf("cis_aws", "1.20", signals)?.status).toBe("passing")
	})
})
