import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import {
	SECURITY_AREAS,
	SecurityAreaLiteral,
	SecurityAreaStateLiteral,
	SecurityServiceRef,
	SecuritySeverityLiteral,
} from "../mcp-outputs/security"
import { SecurityAuditTargetId } from "../security-audit"
import { AuditedRead } from "./audit-log"
import { SessionAuthorization } from "./current-tenant"
import { HttpTaggedError } from "./error-policy"
import { EndpointAccess, handlerChecks } from "./endpoint-access"
import { VcsRepositoryId } from "./vcs"

// The Security hub's All findings page: every source's findings on one scale, worst first, behind
// the `securityPosture` rollout. Each row links to its source's own page.

export const SECURITY_FINDINGS_PAGE_MAX = 200

/** One triage scale across sources: telemetry and device findings are open while they are seen. */
export const SECURITY_FINDING_STATUSES = ["open", "fixed", "dismissed", "accepted_risk"] as const
export const SecurityFindingStatus = Schema.Literals(SECURITY_FINDING_STATUSES)
export type SecurityFindingStatus = typeof SecurityFindingStatus.Type

/** A severity floor: this severity or worse. */
export const SECURITY_SEVERITY_FLOORS = ["critical", "high", "medium", "low"] as const
export const SecuritySeverityFloor = Schema.Literals(SECURITY_SEVERITY_FLOORS)
export type SecuritySeverityFloor = typeof SecuritySeverityFloor.Type

/** Where a finding opens in its source's own page. */
export const SecurityFindingLink = Schema.Union([
	Schema.TaggedStruct("code", { targetId: SecurityAuditTargetId, fingerprint: Schema.String }),
	Schema.TaggedStruct("dependencies", { repositoryId: VcsRepositoryId }),
	Schema.TaggedStruct("exposure", {}),
	Schema.TaggedStruct("runtimes", {}),
	Schema.TaggedStruct("cloud", {
		connectionId: Schema.String,
		region: Schema.String,
		source: Schema.String,
		findingId: Schema.String,
	}),
	Schema.TaggedStruct("devices", {}),
])
export type SecurityFindingLink = typeof SecurityFindingLink.Type

export const SecurityFindingEntry = Schema.Struct({
	source: SecurityAreaLiteral,
	/** Unique per org and source, and the same across syncs: what owners, due dates and tickets key on. */
	findingKey: Schema.String,
	severity: SecuritySeverityLiteral,
	title: Schema.String,
	/** The repository and file, lockfile, service, cloud resource or device source. */
	resource: Schema.String,
	status: SecurityFindingStatus,
	/** The one thing to do or know next. */
	detail: Schema.String,
	/** Services the finding reaches in production; empty when none is known to. */
	services: Schema.Array(SecurityServiceRef),
	/** Epoch ms; null for telemetry findings, which have no first sighting stored. */
	firstSeenAt: Schema.NullOr(Schema.Finite),
	lastSeenAt: Schema.NullOr(Schema.Finite),
	link: SecurityFindingLink,
})
export type SecurityFindingEntry = typeof SecurityFindingEntry.Type

/** How one source stands for this read: what it found, or why it read nothing. */
export const SecurityFindingSourceSummary = Schema.Struct({
	source: SecurityAreaLiteral,
	state: SecurityAreaStateLiteral,
	summary: Schema.String,
	/** Findings of this source that matched the filters. */
	matched: Schema.Finite,
	/** True when the source hit a read cap, so findings past it (and matches among them) are missing. */
	capped: Schema.Boolean,
	/** Caps, failed or stale syncs and other reasons this source's read may be incomplete. */
	notes: Schema.Array(Schema.String),
	/** False when the source has no findings of the status asked for (telemetry and devices are only open). */
	applicable: Schema.Boolean,
})
export type SecurityFindingSourceSummary = typeof SecurityFindingSourceSummary.Type

const SearchText = Schema.Trim.check(Schema.isMaxLength(200))

export const SecurityFindingsListRequest = Schema.Struct({
	/** Absent: every source. */
	sources: Schema.optionalKey(
		Schema.Array(SecurityAreaLiteral).check(Schema.isMaxLength(SECURITY_AREAS.length)),
	),
	severity: Schema.optionalKey(SecuritySeverityFloor),
	/** Absent: open. */
	status: Schema.optionalKey(Schema.Literals([...SECURITY_FINDING_STATUSES, "all"])),
	/** Matched against the title, resource and key. */
	search: Schema.optionalKey(SearchText),
	limit: Schema.optionalKey(
		Schema.Number.check(
			Schema.isInt(),
			Schema.isBetween({ minimum: 1, maximum: SECURITY_FINDINGS_PAGE_MAX }),
		),
	),
	offset: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 10_000 })),
	),
	/** The first page's `asOf`, sent back on later pages so they read the same window. Epoch ms. */
	asOf: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
})
export type SecurityFindingsListRequest = typeof SecurityFindingsListRequest.Type

/** Worst first across sources, then the ones running in production. `nextOffset` is null on the last page. */
export const SecurityFindingsListResponse = Schema.Struct({
	findings: Schema.Array(SecurityFindingEntry),
	/** Findings that matched the filters across every source read. */
	total: Schema.Finite,
	nextOffset: Schema.NullOr(Schema.Finite),
	sources: Schema.Array(SecurityFindingSourceSummary),
	/** The telemetry window exposure and runtimes were read over, epoch ms. */
	window: Schema.Struct({ startTime: Schema.Finite, endTime: Schema.Finite }),
	/** When this read was taken, epoch ms: send it back with the next page's offset. */
	asOf: Schema.Finite,
})
export type SecurityFindingsListResponse = typeof SecurityFindingsListResponse.Type

/** The org is not in the `securityPosture` rollout. */
export class SecurityPostureDisabledError extends HttpTaggedError<SecurityPostureDisabledError>()(
	"@maple/http/errors/SecurityPostureDisabledError",
	{ message: Schema.String },
	{
		status: 403,
		code: "security_posture_disabled",
		title: "All findings is not enabled",
		retry: "never",
		recovery: "contact_support",
		exposure: "public_message",
	},
) {}

/** The caller lacks `security:manage`. */
export class SecurityFindingsForbiddenError extends HttpTaggedError<SecurityFindingsForbiddenError>()(
	"@maple/http/errors/SecurityFindingsForbiddenError",
	{ message: Schema.String },
	{
		status: 403,
		code: "security_findings_forbidden",
		title: "Not allowed to read security findings",
		retry: "never",
		recovery: "contact_support",
		exposure: "public_message",
	},
) {}

export class SecurityFindingsApiGroup extends HttpApiGroup.make("securityFindings")
	.add(
		// A POST for the list filters; it only reads.
		HttpApiEndpoint.post("list", "/list", {
			payload: SecurityFindingsListRequest,
			success: SecurityFindingsListResponse,
			error: [SecurityPostureDisabledError, SecurityFindingsForbiddenError],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.prefix("/internal/security-findings")
	.middleware(SessionAuthorization)
	// Findings carry repositories, services, cloud resources and devices, and the read queries telemetry.
	.annotate(AuditedRead, "telemetry.read")
	.annotate(EndpointAccess, handlerChecks("security:manage")) {}
