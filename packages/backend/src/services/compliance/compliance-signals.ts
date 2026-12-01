import type { CloudFindingSource } from "@maple/domain/cloud-security"
import type { SecurityAuditTargetId } from "@maple/domain/security-audit"
import {
	COVERAGE_LABELS,
	type ComplianceCoverageKey,
	type ComplianceSeverity,
	type ComplianceSignalSource,
	type ComplianceReadSource,
	type ControlEvaluation,
	type FailureCount,
	type FindingSignal,
	frameworkOf,
	type ComplianceFrameworkId,
} from "@maple/domain/compliance"
import type { CloudServiceState } from "@maple/domain/cloud-security"
import type { RuntimePosture } from "@maple/domain/runtime-posture"
import { probeCategoryOf } from "@maple/domain/security-telemetry"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import type {
	CloudComplianceFinding,
	CloudFailureCount,
} from "@maple/backend/services/cloud-security/CloudSecurityStore"

// Each source's rows as compliance signals. Pure, so the mapping is tested without a database.

const CLOUD_SOURCE = {
	guardduty: "guardduty",
	securityhub: "securityhub",
	inspector: "inspector",
	access_analyzer: "access_analyzer",
	security_command_center: "security_command_center",
} as const satisfies Record<CloudFindingSource, ComplianceSignalSource>

export const cloudSignal = (row: CloudComplianceFinding): FindingSignal => ({
	source: CLOUD_SOURCE[row.source],
	id: `${row.connectionId}/${row.region}/${row.findingId}`,
	type: row.type,
	title: row.title,
	severity: row.severity,
	securityControlId: row.securityControlId,
	relatedRequirements: row.relatedRequirements,
	link: {
		_tag: "cloud",
		connectionId: row.connectionId,
		region: row.region,
		source: row.source,
		findingId: row.findingId,
	},
})

export const cloudFailure = (row: CloudFailureCount): FailureCount => ({
	source: CLOUD_SOURCE[row.source],
	type: row.type,
	severity: row.severity,
	securityControlId: row.securityControlId,
	relatedRequirements: row.relatedRequirements,
	count: row.count,
})

/** Which coverage key a cloud feed's state stands for. CloudTrail stands for none. */
const FEED_COVERAGE = {
	guardduty: "guardduty_enabled",
	securityhub: "securityhub_enabled",
	inspector: "inspector_enabled",
	access_analyzer: "access_analyzer_enabled",
	security_command_center: "scc_enabled",
} as const satisfies Record<CloudFindingSource, ComplianceCoverageKey>
const FEED_COVERAGE_BY_SOURCE = new Map<string, ComplianceCoverageKey>(Rec.toEntries(FEED_COVERAGE))

/** A feed counts once it is enabled in any region of any connection. */
export const cloudCoverage = (
	states: ReadonlyArray<{ readonly source: string; readonly state: CloudServiceState }>,
): ReadonlyArray<ComplianceCoverageKey> =>
	Arr.dedupe(
		Arr.flatMap(states, (state) => {
			const key = FEED_COVERAGE_BY_SOURCE.get(state.source)
			return state.state !== "enabled" || key === undefined ? [] : [key]
		}),
	)

/** An advisory without a rating is still an open vulnerability. */
export const dependencySeverity = (
	severity: "critical" | "high" | "medium" | "low" | "unknown",
): ComplianceSeverity => (severity === "unknown" ? "medium" : severity)

export const dependencySignal = (row: {
	readonly id: string
	readonly repositoryId: string
	readonly packageName: string
	readonly advisoryId: string
	readonly summary: string | null
	readonly severity: "critical" | "high" | "medium" | "low" | "unknown"
}): FindingSignal => ({
	source: "dependency",
	id: row.id,
	type: row.advisoryId,
	title: `${row.packageName}: ${row.summary ?? row.advisoryId}`,
	severity: dependencySeverity(row.severity),
	securityControlId: null,
	relatedRequirements: [],
	link: { _tag: "dependency", repositoryId: row.repositoryId },
})

/** CVSS bands as NVD names them; a known exploited CVE is high at least. */
export const deviceVulnerabilitySeverity = (
	cvssScore: number | null,
	knownExploited: boolean | null,
): ComplianceSeverity => {
	const byScore: ComplianceSeverity | undefined =
		cvssScore === null
			? undefined
			: cvssScore >= 9
				? "critical"
				: cvssScore >= 7
					? "high"
					: cvssScore >= 4
						? "medium"
						: "low"
	if (knownExploited === true) return byScore === "critical" ? "critical" : "high"
	return byScore ?? "medium"
}

export const deviceVulnerabilitySignal = (row: {
	readonly connectionId: string
	readonly cve: string
	readonly cvssScore: number | null
	readonly knownExploited: boolean | null
	readonly deviceCount: number
}): FindingSignal => ({
	source: "device_vulnerability",
	id: `${row.connectionId}/${row.cve}`,
	type: row.cve,
	title: `${row.cve} on ${row.deviceCount} device${row.deviceCount === 1 ? "" : "s"}`,
	severity: deviceVulnerabilitySeverity(row.cvssScore, row.knownExploited),
	securityControlId: null,
	relatedRequirements: [],
	link: { _tag: "devices" },
})

export const devicePolicySignal = (row: {
	readonly connectionId: string
	readonly policyId: string
	readonly name: string
	readonly critical: boolean
	readonly failingDeviceCount: number
}): FindingSignal => ({
	source: "device_policy",
	id: `${row.connectionId}/${row.policyId}`,
	type: row.name,
	title: `${row.name}: failing on ${row.failingDeviceCount} device${row.failingDeviceCount === 1 ? "" : "s"}`,
	severity: row.critical ? "high" : "medium",
	securityControlId: null,
	relatedRequirements: [],
	link: { _tag: "devices" },
})

const CODE_SEVERITY = {
	informational: "info",
	low: "low",
	medium: "medium",
	high: "high",
	critical: "critical",
} as const satisfies Record<"informational" | "low" | "medium" | "high" | "critical", ComplianceSeverity>

/** A finding with no rating yet reads medium. */
export const codeSeverity = (severity: keyof typeof CODE_SEVERITY | null): ComplianceSeverity =>
	severity === null ? "medium" : CODE_SEVERITY[severity]

export const codeSignal = (row: {
	readonly id: string
	readonly targetId: SecurityAuditTargetId
	readonly fingerprint: string
	readonly title: string
	readonly severity: keyof typeof CODE_SEVERITY | null
}): FindingSignal => ({
	source: "code_audit",
	id: row.id,
	type: "code_audit",
	title: row.title,
	severity: codeSeverity(row.severity),
	securityControlId: null,
	relatedRequirements: [],
	link: { _tag: "code", targetId: row.targetId, fingerprint: row.fingerprint },
})

/** One signal per service and runtime version past end of life. */
export const runtimeSignals = (
	entries: ReadonlyArray<{
		readonly service: string
		readonly runtimeName: string
		readonly posture: RuntimePosture
	}>,
): ReadonlyArray<FindingSignal> =>
	Arr.dedupeWith(
		Arr.flatMap(entries, (entry): ReadonlyArray<FindingSignal> => {
			const posture = entry.posture
			if (posture.status !== "end_of_life") return []
			return [
				{
					source: "runtime",
					id: `${entry.service}/${posture.product}@${posture.version}`,
					type: `${posture.product}@${posture.cycle}`,
					title: `${entry.service} runs ${entry.runtimeName} ${posture.version}, past end of life`,
					severity: "high",
					securityControlId: null,
					relatedRequirements: [],
					link: { _tag: "runtimes", service: entry.service },
				},
			]
		}),
		(a, b) => a.id === b.id,
	)

/** Probes a service answered with a success, outside services that answer every path. */
export const exposureSignals = (
	exposed: ReadonlyArray<{
		readonly service: string
		readonly path: string
		readonly signature: string
		readonly httpStatus: number
	}>,
	catchAll: ReadonlySet<string>,
): ReadonlyArray<FindingSignal> =>
	Arr.flatMap(exposed, (row): ReadonlyArray<FindingSignal> => {
		if (catchAll.has(row.service)) return []
		const category = probeCategoryOf(row.signature) ?? "unclassified"
		return [
			{
				source: "exposure",
				id: `${row.service}:${row.path}`,
				type: category,
				title: `${row.service} answered ${row.httpStatus} to a probe for ${row.path}`,
				severity: category === "secrets" || category === "source_control" ? "critical" : "high",
				securityControlId: null,
				relatedRequirements: [],
				link: { _tag: "exposure", category },
			},
		]
	})

const STATUS_LABEL = {
	passing: "Passing",
	failing: "Failing",
	no_evidence: "No evidence yet",
	unknown: "Unknown: a source could not be read",
	not_covered: "Outside what Maple can see",
} as const satisfies Record<ControlEvaluation["status"], string>

/** A field as RFC 4180 writes it, with a leading formula character neutralized for spreadsheets. */
export const csvField = (value: string): string => {
	const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
	return /[",\n\r]/.test(safe) ? `"${Str.replaceAll('"', '""')(safe)}"` : safe
}

const CSV_HEADER = [
	"Framework",
	"Control",
	"Name",
	"Status",
	"Open findings",
	"Evidence",
	"Missing evidence",
	"Findings",
]

/** The framework's controls as a CSV, one row each, after a line naming sources not read. */
export const complianceCsv = (
	framework: ComplianceFrameworkId,
	evaluations: ReadonlyArray<ControlEvaluation>,
	unavailable: ReadonlyArray<ComplianceReadSource>,
): string => {
	const name = frameworkOf(framework).name
	const rows = Arr.map(evaluations, (entry) => [
		name,
		entry.control.id,
		entry.control.name,
		STATUS_LABEL[entry.status],
		String(entry.failingCount),
		Arr.join(
			Arr.appendAll(
				Arr.appendAll(
					Arr.map(entry.coverage, (key) => COVERAGE_LABELS[key].present),
					Arr.map(entry.supporting, (key) => `${COVERAGE_LABELS[key].present} (supporting)`),
				),
				Arr.map(
					entry.passed,
					(check) =>
						`${check.securityControlId} passed on ${check.checks} resource${check.checks === 1 ? "" : "s"}`,
				),
			),
			"; ",
		),
		Arr.join(
			Arr.map(entry.missing, (key) => COVERAGE_LABELS[key].missing),
			"; ",
		),
		Arr.join(
			Arr.map(Arr.take(entry.failing, 50), (finding) => `[${finding.severity}] ${finding.title}`),
			"; ",
		),
	])
	const notRead =
		unavailable.length === 0
			? []
			: [[`Unavailable sources: ${Arr.join(unavailable, ", ")}; their controls read unknown`]]
	return `${Arr.join(
		Arr.map([...notRead, CSV_HEADER, ...rows], (row) => Arr.join(Arr.map(row, csvField), ",")),
		"\r\n",
	)}\r\n`
}
