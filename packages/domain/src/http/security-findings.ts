import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import {
	SECURITY_AREAS,
	SecurityAreaLiteral,
	SecurityAreaStateLiteral,
	SecurityServiceRef,
	SecuritySeverityLiteral,
} from "../mcp-outputs/security"
import { ActorId, AlertDestinationId, UserId } from "@maple/primitives"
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

/** Who owns a finding. `userId` is null for an agent owner. */
export const SecurityFindingOwner = Schema.Struct({
	actorId: ActorId,
	userId: Schema.NullOr(UserId),
})
export type SecurityFindingOwner = typeof SecurityFindingOwner.Type

export const SECURITY_DUE_SOURCES = ["policy", "manual"] as const
/** When a finding is due: from first seen and the org's policy, or set by hand. */
export const SecurityFindingDue = Schema.Struct({
	/** Epoch ms. */
	at: Schema.Finite,
	source: Schema.Literals(SECURITY_DUE_SOURCES),
})
export type SecurityFindingDue = typeof SecurityFindingDue.Type

/** The finding's issue in a tracker. `state` is the issue's workflow state, as last read. */
export const SecurityFindingTicket = Schema.Struct({
	provider: Schema.Literal("linear"),
	identifier: Schema.String,
	url: Schema.String,
	state: Schema.NullOr(Schema.String),
})
export type SecurityFindingTicket = typeof SecurityFindingTicket.Type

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
	owner: Schema.NullOr(SecurityFindingOwner),
	/** Null when neither the policy (no first sighting, or a severity without a deadline) nor a person set one. */
	due: Schema.NullOr(SecurityFindingDue),
	/** Open and past its due date. */
	overdue: Schema.Boolean,
	ticket: Schema.NullOr(SecurityFindingTicket),
})
export type SecurityFindingEntry = typeof SecurityFindingEntry.Type

/** How one source stands for this read: what it found, or why it read nothing. */
export const SecurityFindingSourceSummary = Schema.Struct({
	source: SecurityAreaLiteral,
	state: SecurityAreaStateLiteral,
	summary: Schema.String,
	/** Findings of this source that matched the filters. */
	matched: Schema.Finite,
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
	/** `mine` is the caller; a user id is that member. Absent: anyone. */
	owner: Schema.optionalKey(Schema.Union([Schema.Literals(["mine", "unassigned"]), UserId])),
	/** True: only findings past their due date. */
	overdue: Schema.optionalKey(Schema.Boolean),
	limit: Schema.optionalKey(
		Schema.Number.check(
			Schema.isInt(),
			Schema.isBetween({ minimum: 1, maximum: SECURITY_FINDINGS_PAGE_MAX }),
		),
	),
	offset: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 10_000 })),
	),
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
})
export type SecurityFindingsListResponse = typeof SecurityFindingsListResponse.Type

/** A finding's stable identity: what owners, due dates and tickets key on. */
export const SecurityFindingKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))

/** Epoch ms between 2000 and 2100. */
const DueAt = Schema.Number.check(
	Schema.isInt(),
	Schema.isBetween({ minimum: 946_684_800_000, maximum: 4_102_444_800_000 }),
)

/** Absent fields stay as they are. `owner: null` unassigns; `dueAt: null` goes back to the policy. */
export const SecurityFindingTrackingRequest = Schema.Struct({
	source: SecurityAreaLiteral,
	findingKey: SecurityFindingKey,
	owner: Schema.optionalKey(Schema.NullOr(UserId)),
	dueAt: Schema.optionalKey(Schema.NullOr(DueAt)),
})
export type SecurityFindingTrackingRequest = typeof SecurityFindingTrackingRequest.Type

/** What is stored for a finding after a write. `dueAt` is the hand-set date, null on the policy. */
export const SecurityFindingTrackingResponse = Schema.Struct({
	source: SecurityAreaLiteral,
	findingKey: Schema.String,
	owner: Schema.NullOr(SecurityFindingOwner),
	dueAt: Schema.NullOr(Schema.Finite),
})
export type SecurityFindingTrackingResponse = typeof SecurityFindingTrackingResponse.Type

/** A member who can own findings. */
export const SecurityFindingOwnerOption = Schema.Struct({
	userId: UserId,
	name: Schema.NullOr(Schema.String),
	email: Schema.String,
})
export type SecurityFindingOwnerOption = typeof SecurityFindingOwnerOption.Type

export const SecurityFindingOwnersResponse = Schema.Struct({
	owners: Schema.Array(SecurityFindingOwnerOption),
})
export type SecurityFindingOwnersResponse = typeof SecurityFindingOwnersResponse.Type

/** Linear for Security findings: whether it is connected, its teams, and the team last used. */
export const SecurityFindingLinearResponse = Schema.Struct({
	connected: Schema.Boolean,
	teams: Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String })),
	defaultTeamId: Schema.NullOr(Schema.String),
})
export type SecurityFindingLinearResponse = typeof SecurityFindingLinearResponse.Type

export const SecurityFindingLinearIssueRequest = Schema.Struct({
	source: SecurityAreaLiteral,
	findingKey: SecurityFindingKey,
	teamId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
})
export type SecurityFindingLinearIssueRequest = typeof SecurityFindingLinearIssueRequest.Type

/** Detaches the finding's issue, so a new one can be filed; the issue itself is left alone. */
export const SecurityFindingTicketUnlinkRequest = Schema.Struct({
	source: SecurityAreaLiteral,
	findingKey: SecurityFindingKey,
})
export type SecurityFindingTicketUnlinkRequest = typeof SecurityFindingTicketUnlinkRequest.Type

/** `unlinked` is false when the finding had no issue. */
export const SecurityFindingTicketUnlinkResponse = Schema.Struct({ unlinked: Schema.Boolean })
export type SecurityFindingTicketUnlinkResponse = typeof SecurityFindingTicketUnlinkResponse.Type

export const SECURITY_DUE_DAYS_MAX = 3650
const DueDays = Schema.Number.check(
	Schema.isInt(),
	Schema.isBetween({ minimum: 1, maximum: SECURITY_DUE_DAYS_MAX }),
)

/** Days from first seen until a finding of each severity is due. Informational and unknown have none. */
export const SecurityFindingDueDays = Schema.Struct({
	critical: DueDays,
	high: DueDays,
	medium: DueDays,
	low: DueDays,
})
export type SecurityFindingDueDays = typeof SecurityFindingDueDays.Type

export const DEFAULT_SECURITY_DUE_DAYS: SecurityFindingDueDays = {
	critical: 7,
	high: 30,
	medium: 90,
	low: 180,
}

export const SECURITY_OVERDUE_DESTINATIONS_MAX = 10

export const SecurityFindingPolicy = Schema.Struct({
	dueDays: SecurityFindingDueDays,
	/** Alert destinations told once when a finding becomes overdue; empty sends nothing. */
	overdueDestinationIds: Schema.Array(AlertDestinationId).check(
		Schema.isMaxLength(SECURITY_OVERDUE_DESTINATIONS_MAX),
	),
})
export type SecurityFindingPolicy = typeof SecurityFindingPolicy.Type

/** The finding store could not be read or written. */
export class SecurityFindingTrackingPersistenceError extends HttpTaggedError<SecurityFindingTrackingPersistenceError>()(
	"@maple/http/errors/SecurityFindingTrackingPersistenceError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
	{
		status: 503,
		code: "security_finding_tracking_unavailable",
		title: "Security findings are temporarily unavailable",
		message: "Security findings are temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

/** A destination in the policy is not one of the org's. */
export class SecurityFindingPolicyInvalidError extends HttpTaggedError<SecurityFindingPolicyInvalidError>()(
	"@maple/http/errors/SecurityFindingPolicyInvalidError",
	{ message: Schema.String },
	{
		status: 400,
		code: "security_finding_policy_invalid",
		title: "Invalid due-date policy",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** The owner picked for a finding is not a member of the org. */
export class SecurityFindingOwnerInvalidError extends HttpTaggedError<SecurityFindingOwnerInvalidError>()(
	"@maple/http/errors/SecurityFindingOwnerInvalidError",
	{ message: Schema.String },
	{
		status: 400,
		code: "security_finding_owner_invalid",
		title: "Invalid finding owner",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** Linear is not connected, or its grant was revoked; connect it on /integrations. */
export class SecurityFindingLinearNotConnectedError extends HttpTaggedError<SecurityFindingLinearNotConnectedError>()(
	"@maple/http/errors/SecurityFindingLinearNotConnectedError",
	{ message: Schema.String },
	{
		status: 409,
		code: "security_finding_linear_not_connected",
		title: "Linear is not connected",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** Linear refused or failed the issue. */
export class SecurityFindingTicketError extends HttpTaggedError<SecurityFindingTicketError>()(
	"@maple/http/errors/SecurityFindingTicketError",
	{ message: Schema.String },
	{
		status: 502,
		code: "security_finding_ticket_failed",
		title: "Linear could not create the issue",
		retry: "backoff",
		recovery: "retry",
		exposure: "public_message",
	},
) {}

/** No finding with that source and key is in the list. */
export class SecurityFindingNotFoundError extends HttpTaggedError<SecurityFindingNotFoundError>()(
	"@maple/http/errors/SecurityFindingNotFoundError",
	{ message: Schema.String },
	{
		status: 404,
		code: "security_finding_not_found",
		title: "Finding not found",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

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
			error: [
				SecurityPostureDisabledError,
				SecurityFindingsForbiddenError,
				SecurityFindingTrackingPersistenceError,
			],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.post("setTracking", "/tracking", {
			payload: SecurityFindingTrackingRequest,
			success: SecurityFindingTrackingResponse,
			error: [
				SecurityPostureDisabledError,
				SecurityFindingsForbiddenError,
				SecurityFindingTrackingPersistenceError,
				SecurityFindingOwnerInvalidError,
				SecurityFindingNotFoundError,
			],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.get("owners", "/owners", {
			success: SecurityFindingOwnersResponse,
			error: [
				SecurityPostureDisabledError,
				SecurityFindingsForbiddenError,
				SecurityFindingTrackingPersistenceError,
			],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.get("linear", "/linear", {
			success: SecurityFindingLinearResponse,
			error: [
				SecurityPostureDisabledError,
				SecurityFindingsForbiddenError,
				SecurityFindingTrackingPersistenceError,
				SecurityFindingTicketError,
			],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.post("createLinearIssue", "/tickets/linear", {
			payload: SecurityFindingLinearIssueRequest,
			success: SecurityFindingTicket,
			error: [
				SecurityPostureDisabledError,
				SecurityFindingsForbiddenError,
				SecurityFindingTrackingPersistenceError,
				SecurityFindingLinearNotConnectedError,
				SecurityFindingTicketError,
				SecurityFindingNotFoundError,
			],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.post("unlinkTicket", "/tickets/unlink", {
			payload: SecurityFindingTicketUnlinkRequest,
			success: SecurityFindingTicketUnlinkResponse,
			error: [
				SecurityPostureDisabledError,
				SecurityFindingsForbiddenError,
				SecurityFindingTrackingPersistenceError,
			],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.get("policy", "/policy", {
			success: SecurityFindingPolicy,
			error: [
				SecurityPostureDisabledError,
				SecurityFindingsForbiddenError,
				SecurityFindingTrackingPersistenceError,
			],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.put("updatePolicy", "/policy", {
			payload: SecurityFindingPolicy,
			success: SecurityFindingPolicy,
			error: [
				SecurityPostureDisabledError,
				SecurityFindingsForbiddenError,
				SecurityFindingTrackingPersistenceError,
				SecurityFindingPolicyInvalidError,
			],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.prefix("/internal/security-findings")
	.middleware(SessionAuthorization)
	// Findings carry repositories, services, cloud resources and devices, and the read queries telemetry.
	.annotate(AuditedRead, "telemetry.read")
	.annotate(EndpointAccess, handlerChecks("security:manage")) {}
