import { Array as Arr, Record as Rec, Schema } from "effect"
import { SecurityAuditTargetId } from "../security-audit"

// What the evaluator reads: open findings each source reports, checks a source ran and passed,
// and which sources and settings are in place. The backend builds these from each source's store.

export const COMPLIANCE_SIGNAL_SOURCES = [
	"guardduty",
	"securityhub",
	"inspector",
	"access_analyzer",
	"security_command_center",
	"dependency",
	"device_vulnerability",
	"device_policy",
	"runtime",
	"exposure",
	"code_audit",
] as const
export const ComplianceSignalSource = Schema.Literals(COMPLIANCE_SIGNAL_SOURCES)
export type ComplianceSignalSource = typeof ComplianceSignalSource.Type

export const ComplianceSeverity = Schema.Literals(["critical", "high", "medium", "low", "info"])
export type ComplianceSeverity = typeof ComplianceSeverity.Type

/**
 * Sources and settings that, once in place, count as evidence: monitoring that is on and finds
 * nothing open, or a setting a control asks for.
 */
export const COMPLIANCE_COVERAGE_KEYS = [
	"guardduty_enabled",
	"securityhub_enabled",
	"inspector_enabled",
	"access_analyzer_enabled",
	"scc_enabled",
	"dependency_scanning",
	"device_management",
	"runtime_telemetry",
	"exposure_telemetry",
	"code_audit",
	"sso_configured",
	"audit_detections",
	"alert_destinations",
] as const
export const ComplianceCoverageKey = Schema.Literals(COMPLIANCE_COVERAGE_KEYS)
export type ComplianceCoverageKey = typeof ComplianceCoverageKey.Type

/** How a coverage key reads as evidence, and what to do when it is missing. */
export const COVERAGE_LABELS = {
	guardduty_enabled: {
		present: "GuardDuty is enabled",
		missing: "Enable GuardDuty on a connected AWS account",
	},
	securityhub_enabled: {
		present: "Security Hub is enabled",
		missing: "Enable Security Hub on a connected AWS account",
	},
	inspector_enabled: {
		present: "Inspector is enabled",
		missing: "Enable Inspector on a connected AWS account",
	},
	access_analyzer_enabled: {
		present: "IAM Access Analyzer is enabled",
		missing: "Enable IAM Access Analyzer on a connected AWS account",
	},
	scc_enabled: {
		present: "Security Command Center is readable",
		missing: "Connect GCP with the security module",
	},
	dependency_scanning: {
		present: "Dependency scanning covers connected repositories",
		missing: "Connect GitHub to scan dependencies",
	},
	device_management: {
		present: "Device management is connected",
		missing: "Connect a device management tool",
	},
	runtime_telemetry: {
		present: "Runtime versions are reported",
		missing: "Send traces from your services",
	},
	exposure_telemetry: {
		present: "Inbound traffic is checked for scanner probes",
		missing: "Send server traces from your services",
	},
	code_audit: { present: "Code audit runs on a repository", missing: "Set up a code audit target" },
	sso_configured: { present: "Enterprise SSO is configured", missing: "Configure enterprise SSO" },
	audit_detections: {
		present: "Audit trail detections are set up",
		missing: "Create a detection on the audit trail",
	},
	alert_destinations: {
		present: "Alerts are delivered to a destination",
		missing: "Add an alert destination",
	},
} as const satisfies Record<ComplianceCoverageKey, { readonly present: string; readonly missing: string }>

/** Where an evidence item opens in the Security hub. */
export const ComplianceEvidenceLink = Schema.Union([
	Schema.TaggedStruct("cloud", {
		connectionId: Schema.String,
		region: Schema.String,
		source: Schema.String,
		findingId: Schema.String,
	}),
	Schema.TaggedStruct("dependency", { repositoryId: Schema.String }),
	Schema.TaggedStruct("devices", {}),
	Schema.TaggedStruct("code", { targetId: SecurityAuditTargetId, fingerprint: Schema.String }),
	Schema.TaggedStruct("runtimes", { service: Schema.String }),
	Schema.TaggedStruct("exposure", { category: Schema.String }),
])
export type ComplianceEvidenceLink = typeof ComplianceEvidenceLink.Type

/** An open problem one source reports. */
export interface FindingSignal {
	readonly source: ComplianceSignalSource
	/** Unique within the source. */
	readonly id: string
	/** The source's type: a GuardDuty finding type, an SCC `class/CATEGORY`, a CVE, a probe category. */
	readonly type: string
	readonly title: string
	readonly severity: ComplianceSeverity
	/** Security Hub's consolidated control id (`IAM.6`); null elsewhere. */
	readonly securityControlId: string | null
	/** Security Hub's `RelatedRequirements`, like `CIS AWS Foundations Benchmark v3.0.0/1.4`. */
	readonly relatedRequirements: ReadonlyArray<string>
	readonly link: ComplianceEvidenceLink
}

/**
 * How many open findings share everything a rule matches on. Counted in full by each store, so a
 * control fails however many findings there are; `findings` lists only the most severe.
 */
export interface FailureCount {
	readonly source: ComplianceSignalSource
	/** Null when the source counts per severity only: its rules match every type. */
	readonly type: string | null
	readonly severity: ComplianceSeverity
	readonly securityControlId: string | null
	readonly relatedRequirements: ReadonlyArray<string>
	readonly count: number
}

/** The reads one compliance evaluation makes; one that fails leaves its controls unknown. */
export const COMPLIANCE_READ_SOURCES = [
	"cloud",
	"dependencies",
	"devices",
	"code",
	"settings",
	"telemetry",
] as const
export const ComplianceReadSource = Schema.Literals(COMPLIANCE_READ_SOURCES)
export type ComplianceReadSource = typeof ComplianceReadSource.Type

export const READ_SOURCE_OF_SIGNAL = {
	guardduty: "cloud",
	securityhub: "cloud",
	inspector: "cloud",
	access_analyzer: "cloud",
	security_command_center: "cloud",
	dependency: "dependencies",
	device_vulnerability: "devices",
	device_policy: "devices",
	runtime: "telemetry",
	exposure: "telemetry",
	code_audit: "code",
} as const satisfies Record<ComplianceSignalSource, ComplianceReadSource>

export const READ_SOURCE_OF_COVERAGE = {
	guardduty_enabled: "cloud",
	securityhub_enabled: "cloud",
	inspector_enabled: "cloud",
	access_analyzer_enabled: "cloud",
	scc_enabled: "cloud",
	dependency_scanning: "dependencies",
	device_management: "devices",
	runtime_telemetry: "telemetry",
	exposure_telemetry: "telemetry",
	code_audit: "code",
	sso_configured: "settings",
	audit_detections: "settings",
	alert_destinations: "settings",
} as const satisfies Record<ComplianceCoverageKey, ComplianceReadSource>

/** A Security Hub control that passed, on every resource it checked that is still active. */
export interface PassedCheckSignal {
	readonly securityControlId: string
	readonly relatedRequirements: ReadonlyArray<string>
	/** Resources the control passed on. */
	readonly checks: number
}

export interface ComplianceSignals {
	/** Open findings listed as evidence, most severe first; may be capped. */
	readonly findings: ReadonlyArray<FindingSignal>
	/** Every open finding, counted: what decides whether a control fails. */
	readonly failures: ReadonlyArray<FailureCount>
	readonly passedChecks: ReadonlyArray<PassedCheckSignal>
	readonly coverage: ReadonlyArray<ComplianceCoverageKey>
	/** Reads that failed: controls they feed show unknown rather than passing. */
	readonly unavailable: ReadonlyArray<ComplianceReadSource>
}

/** The failure counts of a list of findings, for sources small enough to read in full. */
export const failureCountsOf = (findings: ReadonlyArray<FindingSignal>): ReadonlyArray<FailureCount> =>
	Arr.flatMap(
		Rec.values(
			Arr.groupBy(findings, (finding) =>
				Arr.join(
					[
						finding.source,
						finding.type,
						finding.severity,
						finding.securityControlId ?? "",
						...finding.relatedRequirements,
					],
					"\u0000",
				),
			),
		),
		(group) =>
			Arr.match(group, {
				onEmpty: () => [],
				onNonEmpty: ([first]) => [
					{
						source: first.source,
						type: first.type,
						severity: first.severity,
						securityControlId: first.securityControlId,
						relatedRequirements: first.relatedRequirements,
						count: group.length,
					},
				],
			}),
	)
