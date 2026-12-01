import { ComplianceControlsResponse, ComplianceSummaryResponse } from "@maple/domain/http"
import { Array as Arr, Schema } from "effect"

// Readiness for `/security/compliance`: an org with AWS, a repository and Fleet connected, and
// one with nothing connected yet. SOC 2 controls only; the other frameworks share the shape.

type SummaryEncoded = typeof ComplianceSummaryResponse.Encoded
type ControlsEncoded = typeof ComplianceControlsResponse.Encoded
type ControlEncoded = ControlsEncoded["controls"][number]
/** A control as the fixture writes it: `unavailable` only where a source could not be read. */
type ControlFixture = Omit<ControlEncoded, "unavailable"> & {
	readonly unavailable?: ControlEncoded["unavailable"]
}
type ReadSource = ControlEncoded["unavailable"][number]

const TARGET_ID = "5ec0a0d1-0000-4000-8000-000000000001"
const REPOSITORY_ID = "5ec0a0d1-0000-4000-8000-0000000000aa"
const CONNECTION_ID = "8a3c6f1e-6b8f-4e6b-9a1e-2f4c5d6e7f80"

const FRAMEWORKS = {
	soc2: {
		id: "soc2",
		name: "SOC 2",
		version: "Trust Services Criteria (2017, revised 2022)",
		description: "The AICPA criteria for security, availability and confidentiality.",
	},
	iso27001: {
		id: "iso27001",
		name: "ISO 27001",
		version: "ISO/IEC 27001:2022 Annex A",
		description: "The Annex A controls of the information security management standard.",
	},
	cis_aws: {
		id: "cis_aws",
		name: "CIS AWS Foundations",
		version: "CIS AWS Foundations Benchmark v3.0.0",
		description: "Configuration checks for AWS accounts, as Security Hub runs them.",
	},
} as const

const CONNECTED: SummaryEncoded["coverage"] = [
	{ key: "securityhub_enabled", present: true, label: "Security Hub is enabled" },
	{ key: "guardduty_enabled", present: true, label: "GuardDuty is enabled" },
	{ key: "dependency_scanning", present: true, label: "Dependency scanning covers connected repositories" },
	{ key: "device_management", present: true, label: "Device management is connected" },
	{ key: "code_audit", present: true, label: "Code audit runs on a repository" },
	{ key: "sso_configured", present: false, label: "Configure enterprise SSO" },
	{ key: "alert_destinations", present: false, label: "Add an alert destination" },
]

const NOTHING: SummaryEncoded["coverage"] = [
	{ key: "securityhub_enabled", present: false, label: "Enable Security Hub on a connected AWS account" },
	{ key: "dependency_scanning", present: false, label: "Connect GitHub to scan dependencies" },
	{ key: "device_management", present: false, label: "Connect a device management tool" },
	{ key: "sso_configured", present: false, label: "Configure enterprise SSO" },
]

const populatedControls: ReadonlyArray<ControlFixture> = [
	{
		id: "CC6.1",
		name: "Logical access security",
		description: "Access to systems and data is restricted and protected.",
		status: "failing",
		failingCount: 4,
		failing: [
			{
				source: "securityhub",
				id: "arn:aws:securityhub:us-east-1:111111111111:subscription/iam-6",
				type: "IAM.6",
				title: "Hardware MFA should be enabled for the root user",
				severity: "critical",
				link: {
					_tag: "cloud",
					connectionId: CONNECTION_ID,
					region: "us-east-1",
					source: "securityhub",
					findingId: "iam-6",
				},
			},
			{
				source: "code_audit",
				id: "authz-bypass",
				type: "code",
				title: "Missing org check on the invoice export route",
				severity: "high",
				link: { _tag: "code", targetId: TARGET_ID, fingerprint: "authz-bypass" },
			},
		],
		passed: [{ securityControlId: "IAM.4", checks: 1 }],
		coverage: [{ key: "sso_configured", present: false, label: "Configure enterprise SSO" }],
	},
	{
		id: "CC6.2",
		name: "User registration",
		description: "Users are registered and authorized before access is granted.",
		status: "no_evidence",
		failingCount: 0,
		failing: [],
		passed: [],
		coverage: [{ key: "sso_configured", present: false, label: "Configure enterprise SSO" }],
	},
	{
		id: "CC6.4",
		name: "Physical access",
		description: "Physical access to facilities and hardware is restricted.",
		status: "not_covered",
		failingCount: 0,
		failing: [],
		passed: [],
		coverage: [],
	},
	{
		id: "CC6.7",
		name: "Data in transmission",
		description: "Data is restricted to authorized parties and protected while it moves or is removed.",
		status: "passing",
		failingCount: 0,
		failing: [],
		passed: [{ securityControlId: "S3.5", checks: 12 }],
		coverage: [],
	},
	{
		id: "CC7.1",
		name: "Vulnerability detection",
		description: "Configuration changes and new vulnerabilities are detected.",
		status: "failing",
		failingCount: 1,
		failing: [
			{
				source: "dependency",
				id: "GHSA-c76h-2ccp-4975",
				type: "GHSA-c76h-2ccp-4975",
				title: "undici 6.19.2: Use of insufficiently random values",
				severity: "medium",
				link: { _tag: "dependency", repositoryId: REPOSITORY_ID },
			},
		],
		passed: [],
		coverage: [
			{
				key: "dependency_scanning",
				present: true,
				label: "Dependency scanning covers connected repositories",
			},
		],
	},
	{
		id: "CC7.2",
		name: "Anomaly monitoring",
		description: "System components are monitored for anomalies and attacks.",
		status: "passing",
		failingCount: 0,
		failing: [],
		passed: [{ securityControlId: "CloudTrail.1", checks: 2 }],
		coverage: [
			{ key: "guardduty_enabled", present: true, label: "GuardDuty is enabled", supporting: true },
		],
	},
]

const nothingControls: ReadonlyArray<ControlFixture> = [
	{
		id: "CC6.1",
		name: "Logical access security",
		description: "Access to systems and data is restricted and protected.",
		status: "no_evidence",
		failingCount: 0,
		failing: [],
		passed: [],
		coverage: [
			{
				key: "securityhub_enabled",
				present: false,
				label: "Enable Security Hub on a connected AWS account",
			},
		],
	},
	{
		id: "CC6.4",
		name: "Physical access",
		description: "Physical access to facilities and hardware is restricted.",
		status: "not_covered",
		failingCount: 0,
		failing: [],
		passed: [],
		coverage: [],
	},
	{
		id: "CC7.1",
		name: "Vulnerability detection",
		description: "Configuration changes and new vulnerabilities are detected.",
		status: "no_evidence",
		failingCount: 0,
		failing: [],
		passed: [],
		coverage: [
			{ key: "dependency_scanning", present: false, label: "Connect GitHub to scan dependencies" },
		],
	},
]

const tally = (controls: ReadonlyArray<ControlFixture>) => ({
	passing: Arr.filter(controls, (control) => control.status === "passing").length,
	failing: Arr.filter(controls, (control) => control.status === "failing").length,
	noEvidence: Arr.filter(controls, (control) => control.status === "no_evidence").length,
	unknown: Arr.filter(controls, (control) => control.status === "unknown").length,
	notCovered: Arr.filter(controls, (control) => control.status === "not_covered").length,
	total: controls.length,
})

const EMPTY_TALLY = { passing: 0, failing: 0, noEvidence: 0, unknown: 0, notCovered: 0, total: 0 }

const summaryOf = (
	controls: ReadonlyArray<ControlFixture>,
	coverage: SummaryEncoded["coverage"],
	nowMs: number,
	unavailable: ReadonlyArray<ReadSource> = [],
) =>
	Schema.decodeSync(ComplianceSummaryResponse)({
		frameworks: [
			{ ...FRAMEWORKS.soc2, ...tally(controls) },
			{ ...FRAMEWORKS.iso27001, ...EMPTY_TALLY, failing: controls === populatedControls ? 3 : 0 },
			{ ...FRAMEWORKS.cis_aws, ...EMPTY_TALLY },
		],
		coverage,
		unavailable,
		cisEvidence: "found",
		evaluatedAt: nowMs,
	})

const controlsOf = (
	controls: ReadonlyArray<ControlFixture>,
	nowMs: number,
	unavailable: ReadonlyArray<ReadSource> = [],
	cisEvidence: ControlsEncoded["cisEvidence"] = "found",
	framework: keyof typeof FRAMEWORKS = "soc2",
) =>
	Schema.decodeSync(ComplianceControlsResponse)({
		framework: { ...FRAMEWORKS[framework], ...tally(controls) },
		controls: Arr.map(controls, (control) => ({ ...control, unavailable: control.unavailable ?? [] })),
		unavailable,
		cisEvidence,
		evaluatedAt: nowMs,
	})

export const populatedSummary = (nowMs: number) => summaryOf(populatedControls, CONNECTED, nowMs)
export const populatedControlsPage = (nowMs: number) => controlsOf(populatedControls, nowMs)

export const nothingConnectedSummary = (nowMs: number) => summaryOf(nothingControls, NOTHING, nowMs)
export const nothingConnectedControls = (nowMs: number) => controlsOf(nothingControls, nowMs)

/** Cloud could not be read this time: what it feeds reads unknown, a failure stays failing. */
export const partialControlsPage = (nowMs: number) =>
	controlsOf(
		Arr.map(populatedControls, (control) =>
			control.id === "CC6.7" || control.id === "CC7.2"
				? { ...control, status: "unknown" as const, passed: [], unavailable: ["cloud" as const] }
				: control,
		),
		nowMs,
		["cloud"],
	)

/** CIS AWS with Security Hub on but only earlier CIS versions reporting. */
export const cisEarlierVersionsPage = (nowMs: number) =>
	controlsOf(
		[
			{
				id: "1.4",
				name: "No root user access key",
				description: "The root user has no access keys.",
				status: "no_evidence",
				failingCount: 0,
				failing: [],
				passed: [],
				coverage: [
					{
						key: "securityhub_enabled",
						present: true,
						label: "Security Hub is enabled",
						supporting: true,
					},
				],
			},
		],
		nowMs,
		[],
		"earlier_versions_only",
		"cis_aws",
	)
