/**
 * Cloud and device findings on the Security Center's row: both sources sync into Postgres, so
 * each row carries its first sighting and the store's own key.
 */
import { DateTime, Number as Num, Array as Arr } from "effect"
import type { CloudSecurityFindingRow } from "@maple/db/tables"
import { CLOUD_FINDING_SOURCE_SPECS, type CloudFindingSeverity } from "@maple/domain/cloud-security"
import type {
	CloudFindingAffectedService,
	DevicePolicyFinding,
	DevicesResponse,
	DeviceVulnerabilityFinding,
	SecurityFindingStatus,
} from "@maple/domain/http"
import type { SecuritySeverity } from "@maple/domain/security-findings"
import { severityOfScore } from "../cvss"
import {
	type AreaGate,
	type AreaResult,
	gated,
	plural,
	type SourcedFindingRow,
	stateOf,
	truncate,
} from "./rows"

/** Cloud findings read per status, worst first: the store pages them severity first. */
export const CLOUD_READ_LIMIT = 200

interface CloudRow {
	readonly row: CloudSecurityFindingRow
	/** Services whose spans carried the resource in the last day, busiest first. */
	readonly services: ReadonlyArray<CloudFindingAffectedService>
}

export type CloudRead =
	| {
			readonly _tag: "read"
			readonly findings: ReadonlyArray<CloudRow>
			/** True when a status read hit `CLOUD_READ_LIMIT`. */
			readonly capped: boolean
			/** False when the telemetry match could not be read, so `services` are unknown. */
			readonly telemetryMatched: boolean
	  }
	| AreaGate

const CLOUD_SEVERITY = {
	critical: "critical",
	high: "high",
	medium: "medium",
	low: "low",
	info: "informational",
} satisfies Record<CloudFindingSeverity, SecuritySeverity>

/** Archived in the console reads as dismissed; resolved by the provider as fixed. */
const CLOUD_TRIAGE = {
	active: "open",
	archived: "dismissed",
	resolved: "fixed",
} satisfies Record<CloudSecurityFindingRow["status"], SecurityFindingStatus>

const resourceOf = (row: CloudSecurityFindingRow): string =>
	`${row.provider} ${row.accountId} ${row.resourceName ?? row.resourceId}`

const cloudRows = (findings: ReadonlyArray<CloudRow>): ReadonlyArray<SourcedFindingRow> =>
	Arr.map(findings, ({ row, services }): SourcedFindingRow => {
		const findingKey = Arr.join([row.connectionId, row.region, row.source, row.findingId], ":")
		return {
			area: "cloud",
			id: findingKey,
			// The store's primary key, org aside: a later poll updates the same row.
			findingKey,
			severity: CLOUD_SEVERITY[row.severity],
			title: row.title,
			location: resourceOf(row),
			status: CLOUD_TRIAGE[row.status],
			detail: Arr.join(
				Arr.filter(
					[
						`${CLOUD_FINDING_SOURCE_SPECS[row.source].title} ${row.type}`,
						row.description === null ? undefined : truncate(row.description, 200),
					],
					(part) => part !== undefined,
				),
				": ",
			),
			services: Arr.map(services, (service) => ({ service: service.service, environment: "" })),
			lastSeen: DateTime.formatIso(DateTime.makeUnsafe(row.lastSeenAt)),
			triage: CLOUD_TRIAGE[row.status],
			firstSeenAt: row.firstSeenAt,
			lastSeenAt: row.lastSeenAt,
			link: {
				_tag: "cloud",
				connectionId: row.connectionId,
				region: row.region,
				source: row.source,
				findingId: row.findingId,
			},
		}
	})

export const cloudArea = (read: CloudRead): AreaResult => {
	if (read._tag !== "read") return gated("cloud", read)
	const rows = cloudRows(read.findings)
	const open = Arr.filter(rows, (row) => row.triage === "open").length
	const reached = Arr.filter(rows, (row) => row.triage === "open" && row.services.length > 0).length
	return {
		area: "cloud",
		state: stateOf(rows),
		summary: read.telemetryMatched
			? `${plural(open, "active cloud finding")}; ${reached} on a resource production telemetry touched in the last day.`
			: `${plural(open, "active cloud finding")}; telemetry could not be matched, so none says which services it reaches.`,
		rows,
		notes: read.capped
			? [
					`Only the ${CLOUD_READ_LIMIT} worst cloud findings per status were read; the Cloud page lists the rest.`,
				]
			: [],
	}
}

export type DevicesRead = { readonly _tag: "read"; readonly devices: DevicesResponse } | AreaGate

/** A critical policy is the source's own high bar; other failing policies are medium. */
const policySeverity = (policy: DevicePolicyFinding): SecuritySeverity =>
	policy.critical ? "high" : "medium"

/** By score; an unscored CVE on the known exploited list is high, any other unscored one unknown. */
export const deviceDisplaySeverity = (
	finding: Pick<DeviceVulnerabilityFinding, "cvssScore" | "knownExploited">,
): SecuritySeverity =>
	finding.cvssScore !== null
		? finding.cvssScore === 0
			? "informational"
			: severityOfScore(finding.cvssScore)
		: finding.knownExploited === true
			? "high"
			: "unknown"

const devicesWord = (n: number) => plural(n, "device")

const policyRow = (policy: DevicePolicyFinding): SourcedFindingRow => {
	const findingKey = Arr.join(["policy", policy.source, policy.connectionId, policy.policyId], ":")
	return {
		area: "devices",
		id: findingKey,
		// The store keys a policy on its connection and the source's policy id.
		findingKey,
		severity: policySeverity(policy),
		title: `${policy.name} fails on ${devicesWord(policy.failingDeviceCount)}`,
		location: Arr.join(
			Arr.filter([policy.source, policy.groupName, policy.platform], (part) => part !== null),
			" ",
		),
		status: "failing",
		detail:
			policy.resolution ??
			policy.description ??
			"Fix the failing devices in the device management tool.",
		services: [],
		lastSeen:
			policy.countedAt === null ? null : DateTime.formatIso(DateTime.makeUnsafe(policy.countedAt)),
		triage: "open",
		firstSeenAt: policy.firstSeenAt,
		lastSeenAt: policy.countedAt,
		link: { _tag: "devices" },
	}
}

const vulnerabilityRow = (finding: DeviceVulnerabilityFinding): SourcedFindingRow => {
	const findingKey = Arr.join(["cve", finding.source, finding.connectionId, finding.cve], ":")
	const software = Arr.join(
		Arr.map(Arr.take(finding.software, 3), (item) => `${item.name} ${item.version}`),
		", ",
	)
	const fixes = Arr.filter(
		Arr.map(finding.software, (item) => item.resolvedInVersion),
		(version) => version !== null,
	)
	return {
		area: "devices",
		id: findingKey,
		findingKey,
		severity: deviceDisplaySeverity(finding),
		title: `${finding.cve} on ${devicesWord(finding.deviceCount)}${software === "" ? "" : ` (${software})`}`,
		location: finding.source,
		status: finding.knownExploited === true ? "known exploited" : "vulnerable",
		detail:
			fixes.length === 0
				? "No fixed version reported: remove or replace the affected software."
				: `Fixed in ${Arr.join(Arr.dedupe(fixes), ", ")}.`,
		services: [],
		lastSeen: null,
		triage: "open",
		firstSeenAt: finding.firstSeenAt,
		lastSeenAt: null,
		link: { _tag: "devices" },
	}
}

export const devicesArea = (read: DevicesRead): AreaResult => {
	if (read._tag !== "read") return gated("devices", read)
	const { devices } = read
	const rows = [
		...Arr.map(devices.policies, policyRow),
		...Arr.map(devices.vulnerabilities, vulnerabilityRow),
	]
	const failed = Arr.filter(devices.sources, (source) => source.error !== null)
	return {
		area: "devices",
		state: rows.length === 0 ? "clear" : "findings",
		summary: `${plural(devices.sources.length, "device source")} connected: ${plural(devices.policies.length, "failing policy")} and ${plural(Num.sum(devices.vulnerabilities.length, devices.moreVulnerabilities), "CVE")} on enrolled devices.`,
		rows,
		notes: [
			...(devices.moreVulnerabilities > 0
				? [
						`${devices.moreVulnerabilities} more device CVEs are past the ones listed; the Devices page links each source's full list.`,
					]
				: []),
			...Arr.map(
				failed,
				(source) =>
					`The last ${source.kind} sync failed${source.error === null ? "" : `: ${truncate(source.error, 160)}`}; its findings may be stale.`,
			),
		],
	}
}
