import { Array as Arr, Schema } from "effect"

// The frameworks the Compliance page reads against, and the controls of each that the page lists.
// Readiness, not certification: a control shows what Maple's signals say about it, nothing more.

export const COMPLIANCE_FRAMEWORK_IDS = ["soc2", "iso27001", "cis_aws"] as const
export const ComplianceFrameworkId = Schema.Literals(COMPLIANCE_FRAMEWORK_IDS)
export type ComplianceFrameworkId = typeof ComplianceFrameworkId.Type

export interface ComplianceFramework {
	readonly id: ComplianceFrameworkId
	readonly name: string
	/** The edition the control ids follow. */
	readonly version: string
	readonly description: string
}

export interface ComplianceControl {
	readonly framework: ComplianceFrameworkId
	/** The framework's own id: `CC6.1`, `A.8.8`, `1.4`. Unique within the framework. */
	readonly id: string
	readonly name: string
	/** One plain sentence on what the control asks for. */
	readonly description: string
}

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
} as const satisfies Record<ComplianceFrameworkId, ComplianceFramework>

export const COMPLIANCE_FRAMEWORKS: ReadonlyArray<ComplianceFramework> = Arr.map(
	COMPLIANCE_FRAMEWORK_IDS,
	(id) => FRAMEWORKS[id],
)

const control =
	(framework: ComplianceFrameworkId) =>
	(id: string, name: string, description: string): ComplianceControl => ({
		framework,
		id,
		name,
		description,
	})

const soc2 = control("soc2")
const iso = control("iso27001")
const cis = control("cis_aws")

export const SOC2_CONTROLS: ReadonlyArray<ComplianceControl> = [
	soc2(
		"CC1.1",
		"Integrity and ethical values",
		"The organization shows a commitment to integrity and ethics.",
	),
	soc2("CC1.4", "Competence", "The organization attracts, develops and keeps competent people."),
	soc2(
		"CC2.2",
		"Internal communication",
		"Security objectives and responsibilities are communicated internally.",
	),
	soc2("CC3.2", "Risk identification", "Risks to objectives are identified and analyzed."),
	soc2(
		"CC5.3",
		"Policies and procedures",
		"Control activities are deployed through policies and procedures.",
	),
	soc2("CC6.1", "Logical access security", "Access to systems and data is restricted and protected."),
	soc2("CC6.2", "User registration", "Users are registered and authorized before access is granted."),
	soc2("CC6.3", "Least privilege", "Access is granted, changed and removed based on roles and need."),
	soc2("CC6.4", "Physical access", "Physical access to facilities and hardware is restricted."),
	soc2("CC6.5", "Asset disposal", "Data is removed from assets before they are disposed of."),
	soc2(
		"CC6.6",
		"Boundary protection",
		"Systems are protected against threats from outside their boundaries.",
	),
	soc2(
		"CC6.7",
		"Data in transmission",
		"Data is restricted to authorized parties and protected while it moves or is removed.",
	),
	soc2("CC6.8", "Malicious software", "Unauthorized or malicious software is prevented or detected."),
	soc2("CC7.1", "Vulnerability detection", "Configuration changes and new vulnerabilities are detected."),
	soc2("CC7.2", "Anomaly monitoring", "System components are monitored for anomalies and attacks."),
	soc2(
		"CC7.3",
		"Security event evaluation",
		"Security events are evaluated to decide whether they are incidents.",
	),
	soc2("CC7.4", "Incident response", "Identified incidents are responded to with a defined program."),
	soc2("CC8.1", "Change management", "Changes to systems are authorized, tested and approved."),
	soc2("CC9.2", "Vendor risk", "Risks from vendors and business partners are assessed and managed."),
	soc2(
		"A1.2",
		"Backup and recovery",
		"Backups and recovery infrastructure support availability commitments.",
	),
]

export const ISO27001_CONTROLS: ReadonlyArray<ComplianceControl> = [
	iso(
		"A.5.1",
		"Policies for information security",
		"Security policies are defined, approved and communicated.",
	),
	iso("A.5.7", "Threat intelligence", "Information about threats is collected and analyzed."),
	iso("A.5.15", "Access control", "Rules for physical and logical access are set and enforced."),
	iso("A.5.16", "Identity management", "The full life cycle of identities is managed."),
	iso("A.5.17", "Authentication information", "Passwords and other credentials are allocated and managed."),
	iso("A.5.18", "Access rights", "Access rights are provisioned, reviewed and removed."),
	iso("A.5.19", "Supplier relationships", "Risks from suppliers' products and services are managed."),
	iso(
		"A.5.24",
		"Incident management planning",
		"Incident management is planned, with roles and procedures.",
	),
	iso(
		"A.5.25",
		"Assessment of security events",
		"Security events are assessed and classed as incidents or not.",
	),
	iso("A.5.26", "Response to incidents", "Incidents are responded to with documented procedures."),
	iso(
		"A.6.3",
		"Security awareness and training",
		"People receive security awareness, education and training.",
	),
	iso(
		"A.7.1",
		"Physical security perimeters",
		"Areas with information and assets have physical perimeters.",
	),
	iso("A.8.1", "User endpoint devices", "Information on or reachable from user devices is protected."),
	iso("A.8.2", "Privileged access rights", "Privileged access is restricted and managed."),
	iso(
		"A.8.5",
		"Secure authentication",
		"Authentication is implemented securely, with strong factors where needed.",
	),
	iso("A.8.7", "Protection against malware", "Protection against malware is in place and kept current."),
	iso("A.8.8", "Technical vulnerabilities", "Vulnerabilities are found, assessed and fixed in time."),
	iso("A.8.9", "Configuration management", "Secure configurations are set, monitored and reviewed."),
	iso("A.8.12", "Data leakage prevention", "Measures stop sensitive data from leaking."),
	iso("A.8.13", "Information backup", "Backups are taken and tested."),
	iso("A.8.15", "Logging", "Activity, exceptions and security events are logged and kept."),
	iso("A.8.16", "Monitoring activities", "Networks and systems are monitored for anomalous behavior."),
	iso("A.8.20", "Network security", "Networks and devices are secured and controlled."),
	iso("A.8.24", "Use of cryptography", "Cryptography and key management are used effectively."),
	iso("A.8.28", "Secure coding", "Secure coding principles are applied to software development."),
	iso("A.8.29", "Security testing", "Security testing is part of the development life cycle."),
	iso("A.8.32", "Change management", "Changes to systems follow change management procedures."),
]

// The v3.0.0 recommendations Security Hub checks. Ids match the `RelatedRequirements` it reports.
export const CIS_AWS_CONTROLS: ReadonlyArray<ComplianceControl> = [
	cis("1.4", "No root user access key", "The root user has no access key."),
	cis("1.5", "MFA on the root user", "The root user signs in with multi-factor authentication."),
	cis("1.6", "Hardware MFA on the root user", "The root user uses a hardware MFA device."),
	cis("1.8", "Password length", "The IAM password policy requires at least 14 characters."),
	cis("1.9", "Password reuse", "The IAM password policy prevents password reuse."),
	cis("1.10", "MFA for console users", "Every IAM user with a console password has MFA."),
	cis("1.12", "Unused credentials", "Credentials unused for 45 days or more are disabled."),
	cis("1.14", "Access key rotation", "Access keys are rotated every 90 days or less."),
	cis("1.15", "Permissions through groups", "IAM users get permissions only through groups or roles."),
	cis("1.16", "No full admin policies", "No IAM policy grants full administrative privileges."),
	cis("1.17", "Support role", "A support role exists to manage incidents with AWS Support."),
	cis("1.19", "Expired certificates", "Expired SSL/TLS certificates stored in IAM are removed."),
	cis("1.20", "IAM Access Analyzer", "IAM Access Analyzer is enabled in every active region."),
	cis("2.1.1", "S3 requires TLS", "S3 bucket policies deny requests not sent over HTTPS."),
	cis("2.1.2", "S3 MFA delete", "MFA delete is enabled on S3 buckets."),
	cis("2.1.4", "S3 public access blocked", "S3 Block Public Access is on for buckets and the account."),
	cis("2.2.1", "EBS encryption by default", "New EBS volumes are encrypted by default."),
	cis("2.3.1", "RDS encryption", "RDS instances encrypt data at rest."),
	cis("2.3.2", "RDS minor upgrades", "RDS instances apply minor version upgrades automatically."),
	cis("2.3.3", "RDS not public", "RDS instances are not publicly accessible."),
	cis("2.4.1", "EFS encryption", "EFS file systems encrypt data at rest."),
	cis("3.1", "Multi-region CloudTrail", "CloudTrail is enabled in all regions."),
	cis("3.2", "CloudTrail log validation", "CloudTrail log file validation is enabled."),
	cis("3.3", "AWS Config", "AWS Config is enabled in all regions."),
	cis("3.4", "CloudTrail bucket logging", "Access logging is on for the CloudTrail S3 bucket."),
	cis("3.5", "CloudTrail KMS encryption", "CloudTrail logs are encrypted with KMS keys."),
	cis("3.6", "KMS key rotation", "Rotation is enabled for customer managed KMS keys."),
	cis("3.7", "VPC flow logs", "VPC flow logging is enabled in all VPCs."),
	cis("3.8", "S3 object write logging", "Object-level logging for write events is on for S3."),
	cis("3.9", "S3 object read logging", "Object-level logging for read events is on for S3."),
	cis("5.1", "Network ACL admin ports", "No network ACL allows ingress from 0.0.0.0/0 to admin ports."),
	cis(
		"5.2",
		"Security group admin ports (IPv4)",
		"No security group allows ingress from 0.0.0.0/0 to admin ports.",
	),
	cis(
		"5.3",
		"Security group admin ports (IPv6)",
		"No security group allows ingress from ::/0 to admin ports.",
	),
	cis("5.4", "Default security group", "The default security group of every VPC restricts all traffic."),
	cis("5.6", "EC2 metadata service v2", "EC2 instances require IMDSv2."),
]

export const COMPLIANCE_CONTROLS: ReadonlyArray<ComplianceControl> = [
	...SOC2_CONTROLS,
	...ISO27001_CONTROLS,
	...CIS_AWS_CONTROLS,
]

export const controlsOf = (framework: ComplianceFrameworkId): ReadonlyArray<ComplianceControl> =>
	Arr.filter(COMPLIANCE_CONTROLS, (entry) => entry.framework === framework)

export const frameworkOf = (id: ComplianceFrameworkId): ComplianceFramework => FRAMEWORKS[id]

/** A control's key across frameworks: `soc2:CC6.1`. */
export type ControlKey = `${ComplianceFrameworkId}:${string}`
export const controlKey = (entry: Pick<ComplianceControl, "framework" | "id">): ControlKey =>
	`${entry.framework}:${entry.id}`
