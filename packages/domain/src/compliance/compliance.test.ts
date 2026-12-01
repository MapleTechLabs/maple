import { describe, expect, it } from "vitest"
import { Array as Arr, Option } from "effect"
import {
	COMPLIANCE_CONTROLS,
	COMPLIANCE_FRAMEWORKS,
	COMPLIANCE_RULES,
	type ComplianceSignals,
	type FindingSignal,
	type PassedCheckSignal,
	cisEvidenceOf,
	cisRecommendationOf,
	controlKey,
	controlsOf,
	evaluateFramework,
	failureCountsOf,
	tallyOf,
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
		const signals = withFindings({
			coverage: ["dependency_scanning", "inspector_enabled"],
			findings: [
				finding({ source: "inspector", type: "CVE-2024-1", severity: "medium" }),
				finding({ source: "dependency", type: "GHSA-1", severity: "critical" }),
			],
		})
		const evaluation = statusOf("soc2", "CC7.1", signals)
		expect(evaluation?.status).toBe("failing")
		expect(evaluation?.failingCount).toBe(2)
		expect(Arr.map(evaluation?.failing ?? [], (entry) => entry.type)).toEqual(["GHSA-1", "CVE-2024-1"])
	})

	it("fails a control on counted findings none of which made the listed evidence", () => {
		// A low finding past the listing cap: only its count arrives, and it still fails the control.
		const signals: ComplianceSignals = {
			...NONE,
			coverage: ["dependency_scanning"],
			failures: [
				{
					source: "dependency",
					type: null,
					severity: "low",
					securityControlId: null,
					relatedRequirements: [],
					count: 7000,
				},
			],
		}
		const evaluation = statusOf("iso27001", "A.8.8", signals)
		expect(evaluation?.status).toBe("failing")
		expect(evaluation?.failingCount).toBe(7000)
		expect(evaluation?.failing).toEqual([])
	})

	it("matches a type-less count only to rules that take every type of its source", () => {
		const signals: ComplianceSignals = {
			...NONE,
			failures: [
				{
					source: "guardduty",
					type: null,
					severity: "high",
					securityControlId: null,
					relatedRequirements: [],
					count: 1,
				},
			],
		}
		expect(statusOf("soc2", "CC7.2", signals)?.status).toBe("failing")
		expect(statusOf("soc2", "CC6.8", signals)?.status).toBe("no_evidence")
	})

	it("does not fail a control on an informational finding", () => {
		const signals = withFindings({
			coverage: ["guardduty_enabled"],
			findings: [
				finding({ source: "guardduty", type: "Backdoor:EC2/C&CActivity.B", severity: "info" }),
			],
		})
		expect(statusOf("soc2", "CC6.8", signals)?.status).toBe("passing")
	})

	it("maps GuardDuty malware types to the malware controls and other types only to monitoring", () => {
		const malware = withFindings({
			findings: [finding({ source: "guardduty", type: "Backdoor:EC2/C&CActivity.B" })],
		})
		expect(statusOf("soc2", "CC6.8", malware)?.status).toBe("failing")
		expect(statusOf("iso27001", "A.8.7", malware)?.status).toBe("failing")
		const portscan = withFindings({
			findings: [finding({ source: "guardduty", type: "Recon:EC2/Portscan" })],
		})
		expect(statusOf("soc2", "CC6.8", portscan)?.status).toBe("no_evidence")
		expect(statusOf("soc2", "CC7.2", portscan)?.status).toBe("failing")
	})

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

	it("lists enterprise SSO into Maple as supporting evidence that passes nothing alone", () => {
		const signals: ComplianceSignals = { ...NONE, coverage: ["sso_configured"] }
		const identity = statusOf("iso27001", "A.5.16", signals)
		expect(identity?.status).toBe("no_evidence")
		expect(identity?.supporting).toEqual(["sso_configured"])
		expect(identity?.coverage).toEqual([])
		expect(statusOf("soc2", "CC6.1", signals)?.status).toBe("no_evidence")
	})

	it("does not pass monitoring on GuardDuty or probe telemetry being on somewhere", () => {
		const enabled: ComplianceSignals = {
			...NONE,
			coverage: ["guardduty_enabled", "exposure_telemetry", "scc_enabled"],
		}
		const monitoring = statusOf("soc2", "CC7.2", enabled)
		expect(monitoring?.status).toBe("no_evidence")
		expect(monitoring?.supporting).toEqual(
			expect.arrayContaining(["guardduty_enabled", "exposure_telemetry", "scc_enabled"]),
		)
		// A setting that decides the control still passes it, with the rest as support.
		const detections: ComplianceSignals = {
			...enabled,
			coverage: [...enabled.coverage, "audit_detections"],
		}
		expect(statusOf("soc2", "CC7.2", detections)?.status).toBe("passing")
	})

	it("reads a control unknown when a source that feeds it was not read", () => {
		const signals: ComplianceSignals = {
			...NONE,
			coverage: ["inspector_enabled"],
			unavailable: ["dependencies"],
		}
		const patching = statusOf("soc2", "CC7.1", signals)
		expect(patching?.status).toBe("unknown")
		expect(patching?.unavailable).toEqual(["dependencies"])
		// The failed read does not feed alert delivery, so that control reads as before.
		expect(statusOf("soc2", "CC7.4", signals)?.status).toBe("no_evidence")
		expect(tallyOf(evaluateFramework("soc2", signals)).unknown).toBeGreaterThan(0)
	})

	it("keeps a control failing when another source that feeds it was not read", () => {
		const signals = withFindings({
			findings: [finding({ source: "inspector", type: "CVE-2024-1" })],
			unavailable: ["dependencies"],
		})
		expect(statusOf("soc2", "CC7.1", signals)?.status).toBe("failing")
	})

	it("reads every CIS recommendation unknown when the cloud read failed", () => {
		const signals: ComplianceSignals = { ...NONE, unavailable: ["cloud"] }
		expect(statusOf("cis_aws", "1.4", signals)?.status).toBe("unknown")
	})
})

describe("cisEvidenceOf", () => {
	const securityHub = (relatedRequirements: ReadonlyArray<string>, securityControlId: string | null) =>
		withFindings({
			findings: [
				finding({
					source: "securityhub",
					type:
						securityControlId === null
							? "arn:aws:securityhub:::ruleset/x"
							: "security-control/IAM.4",
					securityControlId,
					relatedRequirements,
				}),
			],
		})

	it("finds v3.0.0 results", () => {
		expect(cisEvidenceOf(securityHub(["CIS AWS Foundations Benchmark v3.0.0/1.4"], "IAM.4"))).toBe(
			"found",
		)
	})

	it("says when only earlier CIS versions report, by requirement or by generator", () => {
		expect(cisEvidenceOf(securityHub(["CIS AWS Foundations Benchmark v1.4.0/1.4"], "IAM.4"))).toBe(
			"earlier_versions_only",
		)
		const generator = withFindings({
			findings: [
				finding({
					source: "securityhub",
					type: "arn:aws:securityhub:::ruleset/cis-aws-foundations-benchmark/v/1.2.0/rule/1.1",
				}),
			],
		})
		expect(cisEvidenceOf(generator)).toBe("earlier_versions_only")
	})

	it("says when no consolidated control results arrive, or CIS is not among them", () => {
		expect(cisEvidenceOf(NONE)).toBe("no_control_results")
		expect(cisEvidenceOf(securityHub([], null))).toBe("no_control_results")
		expect(cisEvidenceOf(securityHub(["NIST.800-53.r5 AC-2"], "IAM.4"))).toBe("not_enabled")
	})
})
