import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { ControlKey } from "./frameworks"
import type { ComplianceCoverageKey, ComplianceSignalSource } from "./signals"

// Which signals speak to which controls. A rule maps only where the link is defensible; a control
// no rule names is outside what Maple can see. CIS AWS needs no rules here: Security Hub names
// the CIS recommendation of each check in `RelatedRequirements`.

export type ComplianceRuleMatch =
	/** Open findings of one source. Absent `prefixes` and `categories` match every type. */
	| {
			readonly _tag: "finding"
			readonly source: ComplianceSignalSource
			/** The type starts with one of these. */
			readonly prefixes?: ReadonlyArray<string>
			/** The type's last `/` segment is one of these (SCC's category). */
			readonly categories?: ReadonlyArray<string>
	  }
	/** Security Hub control results, failed and passed. A trailing `.` names a whole family. */
	| { readonly _tag: "securityhub_control"; readonly controls: ReadonlyArray<string> }
	/** No findings: the coverage key alone is the evidence. */
	| { readonly _tag: "coverage" }

export interface ComplianceRule {
	readonly id: string
	/** Why these signals speak to these controls, in one line. */
	readonly rationale: string
	readonly match: ComplianceRuleMatch
	/** In place, with nothing open the rule matches, it counts as passing evidence. */
	readonly coverage: ComplianceCoverageKey | null
	/** The coverage is listed as evidence but never makes the control pass on its own. */
	readonly supporting?: true
	readonly controls: ReadonlyArray<ControlKey>
}

const GUARDDUTY_MALWARE = [
	"Backdoor:",
	"Trojan:",
	"CryptoCurrency:",
	"Execution:EC2/MaliciousFile",
	"Execution:EBS/MaliciousFile",
	"Execution:S3/MaliciousFile",
	"Execution:ECS/MaliciousFile",
	"Execution:Lambda/MaliciousFile",
	"Execution:Runtime/MaliciousFileExecuted",
]

const GUARDDUTY_CREDENTIALS = [
	"UnauthorizedAccess:IAMUser/",
	"CredentialAccess:",
	"Policy:IAMUser/RootCredentialUsage",
]

export const COMPLIANCE_RULES: ReadonlyArray<ComplianceRule> = [
	// AWS GuardDuty
	{
		id: "guardduty.threats",
		rationale:
			"GuardDuty watches accounts for attacks and anomalies; an open finding is an unhandled event.",
		match: { _tag: "finding", source: "guardduty" },
		coverage: "guardduty_enabled",
		// Enabled in some region is not monitoring of every system.
		supporting: true,
		controls: ["soc2:CC7.2", "soc2:CC7.3", "iso27001:A.8.16", "iso27001:A.5.25"],
	},
	{
		id: "guardduty.malware",
		rationale: "GuardDuty malware and backdoor findings mean malicious software is running.",
		match: { _tag: "finding", source: "guardduty", prefixes: GUARDDUTY_MALWARE },
		coverage: "guardduty_enabled",
		controls: ["soc2:CC6.8", "iso27001:A.8.7"],
	},
	{
		id: "guardduty.credentials",
		rationale: "GuardDuty credential findings mean keys or the root user are being misused.",
		match: { _tag: "finding", source: "guardduty", prefixes: GUARDDUTY_CREDENTIALS },
		coverage: "guardduty_enabled",
		controls: ["soc2:CC6.1", "iso27001:A.5.17", "iso27001:A.8.5"],
	},
	{
		id: "guardduty.threat_intel",
		rationale: "GuardDuty checks traffic against threat intelligence feeds.",
		match: { _tag: "coverage" },
		coverage: "guardduty_enabled",
		controls: ["iso27001:A.5.7"],
	},
	// AWS Inspector
	{
		id: "inspector.vulnerabilities",
		rationale: "Inspector scans workloads for known vulnerabilities.",
		match: { _tag: "finding", source: "inspector" },
		coverage: "inspector_enabled",
		controls: ["soc2:CC7.1", "iso27001:A.8.8"],
	},
	// IAM Access Analyzer
	{
		id: "access_analyzer.external",
		rationale: "Resources shared outside the account widen who can reach them.",
		match: { _tag: "finding", source: "access_analyzer", prefixes: ["ExternalAccess"] },
		coverage: "access_analyzer_enabled",
		controls: ["soc2:CC6.1", "soc2:CC6.6", "iso27001:A.5.15"],
	},
	{
		id: "access_analyzer.internal",
		rationale: "Resources shared across the organization beyond their owners.",
		match: { _tag: "finding", source: "access_analyzer", prefixes: ["InternalAccess"] },
		coverage: "access_analyzer_enabled",
		controls: ["soc2:CC6.3", "iso27001:A.5.15"],
	},
	{
		id: "access_analyzer.unused",
		rationale: "Unused roles, keys and permissions are access that should have been removed.",
		match: { _tag: "finding", source: "access_analyzer", prefixes: ["Unused"] },
		coverage: "access_analyzer_enabled",
		controls: ["soc2:CC6.2", "soc2:CC6.3", "iso27001:A.5.18", "iso27001:A.8.2"],
	},
	{
		id: "access_analyzer.enabled",
		rationale: "CIS asks for IAM Access Analyzer in every active region.",
		match: { _tag: "coverage" },
		coverage: "access_analyzer_enabled",
		controls: ["cis_aws:1.20"],
	},
	// AWS Security Hub controls
	{
		id: "securityhub.configuration",
		rationale: "Security Hub checks resource configuration against security best practices.",
		match: { _tag: "securityhub_control", controls: [""] },
		coverage: "securityhub_enabled",
		controls: ["soc2:CC7.1", "iso27001:A.8.9"],
	},
	{
		id: "securityhub.iam",
		rationale: "Security Hub IAM checks cover root use, MFA, password policy and key rotation.",
		match: { _tag: "securityhub_control", controls: ["IAM."] },
		coverage: null,
		controls: [
			"soc2:CC6.1",
			"soc2:CC6.2",
			"soc2:CC6.3",
			"iso27001:A.5.15",
			"iso27001:A.5.17",
			"iso27001:A.5.18",
			"iso27001:A.8.2",
			"iso27001:A.8.5",
		],
	},
	{
		id: "securityhub.logging",
		rationale: "Security Hub logging checks cover CloudTrail, AWS Config, flow logs and access logs.",
		match: {
			_tag: "securityhub_control",
			controls: ["CloudTrail.", "Config.1", "EC2.6", "S3.9", "S3.22", "S3.23", "ELB.5", "CloudFront.5"],
		},
		coverage: null,
		controls: ["soc2:CC7.2", "iso27001:A.8.15"],
	},
	{
		id: "securityhub.network",
		rationale: "Security Hub network checks cover security groups, network ACLs and default VPC rules.",
		match: {
			_tag: "securityhub_control",
			controls: ["EC2.2", "EC2.13", "EC2.14", "EC2.18", "EC2.19", "EC2.21", "EC2.53", "EC2.54"],
		},
		coverage: null,
		controls: ["soc2:CC6.6", "iso27001:A.8.20"],
	},
	{
		id: "securityhub.public_data",
		rationale: "Security Hub public access checks cover buckets, snapshots, databases and functions.",
		match: {
			_tag: "securityhub_control",
			controls: ["S3.1", "S3.2", "S3.3", "S3.8", "RDS.1", "RDS.2", "EC2.1", "Lambda.1"],
		},
		coverage: null,
		controls: ["soc2:CC6.1", "soc2:CC6.6", "iso27001:A.8.12"],
	},
	{
		id: "securityhub.encryption_at_rest",
		rationale:
			"Security Hub at-rest checks cover EBS, RDS, EFS and CloudTrail encryption and KMS key upkeep.",
		match: {
			_tag: "securityhub_control",
			controls: ["EC2.7", "RDS.3", "EFS.1", "CloudTrail.2", "KMS.3", "KMS.4"],
		},
		coverage: null,
		controls: ["soc2:CC6.1", "iso27001:A.8.24"],
	},
	{
		id: "securityhub.encryption_in_transit",
		rationale: "Security Hub transit checks cover TLS-only access to S3 buckets.",
		match: { _tag: "securityhub_control", controls: ["S3.5"] },
		coverage: null,
		controls: ["soc2:CC6.7", "iso27001:A.8.24"],
	},
	{
		id: "securityhub.kms_policies",
		rationale: "KMS.1 and KMS.2 check that IAM policies do not allow decryption on every key.",
		match: { _tag: "securityhub_control", controls: ["KMS.1", "KMS.2"] },
		coverage: null,
		controls: ["soc2:CC6.1", "soc2:CC6.3", "iso27001:A.5.15", "iso27001:A.8.2"],
	},
	{
		id: "securityhub.patching",
		rationale:
			"Security Hub patch checks cover Systems Manager patching, RDS upgrades and Lambda runtimes.",
		match: {
			_tag: "securityhub_control",
			controls: ["SSM.1", "SSM.2", "RDS.13", "Lambda.2", "Inspector."],
		},
		coverage: null,
		controls: ["soc2:CC7.1", "iso27001:A.8.8"],
	},
	{
		id: "securityhub.threat_detection",
		rationale: "Security Hub checks that GuardDuty is enabled.",
		match: { _tag: "securityhub_control", controls: ["GuardDuty.1"] },
		coverage: null,
		controls: ["soc2:CC7.2", "iso27001:A.8.16"],
	},
	// GCP Security Command Center: the type is `CLASS/CATEGORY`.
	{
		id: "scc.threats",
		rationale: "Security Command Center threat findings are detected attacks.",
		match: { _tag: "finding", source: "security_command_center", prefixes: ["THREAT/"] },
		coverage: "scc_enabled",
		supporting: true,
		controls: ["soc2:CC7.2", "soc2:CC7.3", "iso27001:A.8.16", "iso27001:A.5.25"],
	},
	{
		id: "scc.vulnerabilities",
		rationale: "Security Command Center vulnerability findings are known weaknesses in workloads.",
		match: { _tag: "finding", source: "security_command_center", prefixes: ["VULNERABILITY/"] },
		coverage: "scc_enabled",
		controls: ["soc2:CC7.1", "iso27001:A.8.8"],
	},
	{
		id: "scc.misconfigurations",
		rationale: "Security Command Center misconfiguration findings are insecure resource settings.",
		match: { _tag: "finding", source: "security_command_center", prefixes: ["MISCONFIGURATION/"] },
		coverage: "scc_enabled",
		controls: ["soc2:CC7.1", "iso27001:A.8.9"],
	},
	{
		id: "scc.network",
		rationale: "Open firewall rules and public instances expose services to the internet.",
		match: {
			_tag: "finding",
			source: "security_command_center",
			categories: [
				"OPEN_FIREWALL",
				"OPEN_SSH_PORT",
				"OPEN_RDP_PORT",
				"PUBLIC_IP_ADDRESS",
				"PUBLIC_SQL_INSTANCE",
			],
		},
		coverage: null,
		controls: ["soc2:CC6.6", "iso27001:A.8.20"],
	},
	{
		id: "scc.public_data",
		rationale: "Public buckets and datasets leak data to anyone.",
		match: {
			_tag: "finding",
			source: "security_command_center",
			categories: ["PUBLIC_BUCKET_ACL", "PUBLIC_DATASET", "PUBLIC_LOG_BUCKET"],
		},
		coverage: null,
		controls: ["soc2:CC6.1", "iso27001:A.8.12"],
	},
	{
		id: "scc.identity",
		rationale: "Missing MFA, admin service accounts and unrotated keys weaken access control.",
		match: {
			_tag: "finding",
			source: "security_command_center",
			categories: [
				"MFA_NOT_ENFORCED",
				"ADMIN_SERVICE_ACCOUNT",
				"PRIMITIVE_ROLES_USED",
				"SERVICE_ACCOUNT_KEY_NOT_ROTATED",
				"USER_MANAGED_SERVICE_ACCOUNT_KEY",
			],
		},
		coverage: null,
		controls: ["soc2:CC6.1", "soc2:CC6.3", "iso27001:A.5.17", "iso27001:A.8.2"],
	},
	{
		id: "scc.logging",
		rationale: "Disabled audit or flow logging removes the record of what happened.",
		match: {
			_tag: "finding",
			source: "security_command_center",
			categories: ["AUDIT_LOGGING_DISABLED", "FLOW_LOGS_DISABLED", "BUCKET_LOGGING_DISABLED"],
		},
		coverage: null,
		controls: ["soc2:CC7.2", "iso27001:A.8.15"],
	},
	// Maple's own sources
	{
		id: "dependency.vulnerabilities",
		rationale: "Open advisories in locked dependencies are unpatched third-party vulnerabilities.",
		match: { _tag: "finding", source: "dependency" },
		coverage: "dependency_scanning",
		controls: ["soc2:CC7.1", "iso27001:A.8.8"],
	},
	{
		id: "runtime.end_of_life",
		rationale: "A runtime past end of life gets no more security fixes.",
		match: { _tag: "finding", source: "runtime" },
		coverage: "runtime_telemetry",
		controls: ["soc2:CC7.1", "iso27001:A.8.8"],
	},
	{
		id: "device.vulnerabilities",
		rationale: "CVEs in software installed on devices are unpatched endpoint vulnerabilities.",
		match: { _tag: "finding", source: "device_vulnerability" },
		coverage: "device_management",
		controls: ["soc2:CC7.1", "iso27001:A.8.8", "iso27001:A.8.1"],
	},
	{
		id: "device.policies",
		rationale:
			"Failing device policies (disk encryption, endpoint protection, updates) leave endpoints unprotected.",
		match: { _tag: "finding", source: "device_policy" },
		coverage: "device_management",
		controls: ["soc2:CC6.8", "iso27001:A.8.1", "iso27001:A.8.9"],
	},
	{
		id: "exposure.served_probes",
		rationale:
			"A service that answered a scanner's request for secrets or admin paths may be leaking them.",
		match: { _tag: "finding", source: "exposure" },
		coverage: "exposure_telemetry",
		controls: ["soc2:CC6.1", "soc2:CC6.6", "iso27001:A.8.12"],
	},
	{
		id: "exposure.monitoring",
		rationale: "Inbound traffic is watched for scanner probes.",
		match: { _tag: "coverage" },
		coverage: "exposure_telemetry",
		supporting: true,
		controls: ["soc2:CC7.2", "iso27001:A.8.16"],
	},
	{
		id: "code_audit.findings",
		rationale: "Open code audit findings are security flaws in the organization's own code.",
		match: { _tag: "finding", source: "code_audit" },
		coverage: "code_audit",
		controls: ["soc2:CC7.1", "iso27001:A.8.28", "iso27001:A.8.29"],
	},
	// Settings
	{
		id: "config.sso",
		rationale:
			"Enterprise SSO into Maple shows the organization runs an identity provider, not how its own systems are accessed.",
		match: { _tag: "coverage" },
		coverage: "sso_configured",
		supporting: true,
		controls: ["soc2:CC6.1", "soc2:CC6.2", "iso27001:A.5.16", "iso27001:A.5.17", "iso27001:A.8.5"],
	},
	{
		id: "config.audit_detections",
		rationale: "Detections on the audit trail flag risky changes as they happen.",
		match: { _tag: "coverage" },
		coverage: "audit_detections",
		controls: ["soc2:CC7.2", "soc2:CC7.3", "iso27001:A.8.16", "iso27001:A.5.25"],
	},
	{
		id: "config.alert_destinations",
		rationale: "Alerts reach a team through a destination, the start of incident response.",
		match: { _tag: "coverage" },
		coverage: "alert_destinations",
		controls: ["soc2:CC7.3", "soc2:CC7.4", "iso27001:A.5.24", "iso27001:A.5.26"],
	},
]

/** Whether a Security Hub control id (`IAM.6`) is one the list names; `IAM.` names the family, `` every one. */
export const securityHubControlMatches = (controls: ReadonlyArray<string>, controlId: string): boolean =>
	Arr.some(controls, (entry) =>
		entry === "" || Str.endsWith(".")(entry) ? Str.startsWith(entry)(controlId) : entry === controlId,
	)

/** The last `/` segment of a type: SCC's category. */
const categoryOf = (type: string): string =>
	Option.match(Str.lastIndexOf("/")(type), {
		onNone: () => type,
		onSome: (index) => Str.slice(Num.increment(index))(type),
	})

/** Whether a finding's source and type fit a `finding` match. */
export const findingTypeMatches = (
	match: Extract<ComplianceRuleMatch, { readonly _tag: "finding" }>,
	finding: { readonly source: ComplianceSignalSource; readonly type: string },
): boolean => {
	if (match.source !== finding.source) return false
	if (match.prefixes === undefined && match.categories === undefined) return true
	const byPrefix = Arr.some(match.prefixes ?? [], (prefix) => Str.startsWith(prefix)(finding.type))
	const byCategory = Arr.contains(match.categories ?? [], categoryOf(finding.type))
	return byPrefix || byCategory
}

const CIS_AWS_REQUIREMENT = "CIS AWS Foundations Benchmark v3.0.0/"
/**
 * Earlier CIS AWS versions number their recommendations differently (v1.2.0 1.1 is v3.0.0 1.7):
 * their results are no evidence for a v3.0.0 recommendation, and the page says so.
 */
const CIS_AWS_EARLIER = ["CIS AWS Foundations Benchmark v1.", "cis-aws-foundations-benchmark/v/1."]

/** The CIS AWS v3.0.0 recommendation a Security Hub requirement names, if it names one. */
export const cisRecommendationOf = (requirement: string): string | undefined =>
	Str.startsWith(CIS_AWS_REQUIREMENT)(requirement)
		? Str.slice(CIS_AWS_REQUIREMENT.length)(requirement)
		: undefined

/** Whether a requirement or a Security Hub generator names an earlier CIS AWS version. */
export const namesEarlierCis = (text: string): boolean =>
	Arr.some(CIS_AWS_EARLIER, (marker) => Str.includes(marker)(text))
