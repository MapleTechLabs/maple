import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import { AgentFeedbackId, OrgId, UserId } from "@maple/primitives"
import {
	AgentFeedbackImpact,
	AgentFeedbackKind,
	AgentFeedbackPersistenceError,
	AgentFeedbackTriageForbiddenError,
	AgentType,
} from "./agent-feedback"
import { AuditedRead } from "./audit-log"
import { SessionAuthorization } from "./current-tenant"
import { EndpointAccess, requires } from "./endpoint-access"
import { HttpTaggedError } from "./error-policy"

// The Maple team's triage page: feedback from every org. Dashboard only, and only for admins of
// `MAPLE_INTERNAL_ORG_ID`; every org's admin holds the permission, so the service checks the org.

const PAGE_LIMIT_MAX = 100

/** A report nobody marked done is open. */
export const AgentFeedbackStatus = Schema.Literals(["open", "done"])
export type AgentFeedbackStatus = typeof AgentFeedbackStatus.Type

export const AgentFeedbackReport = Schema.Struct({
	id: AgentFeedbackId,
	/** `name` is null when the organization directory did not answer. */
	organization: Schema.Struct({ id: OrgId, name: Schema.NullOr(Schema.String) }),
	/** The person behind the credential the agent used. */
	userId: UserId,
	kind: AgentFeedbackKind,
	impact: Schema.NullOr(AgentFeedbackImpact),
	summary: Schema.String,
	reason: Schema.String,
	details: Schema.NullOr(Schema.String),
	relatedTo: Schema.NullOr(Schema.String),
	agent: Schema.Struct({
		type: AgentType,
		name: Schema.NullOr(Schema.String),
		model: Schema.NullOr(Schema.String),
		version: Schema.NullOr(Schema.String),
	}),
	/** Epoch ms. */
	createdAt: Schema.Finite,
	/** Null while the report is open. */
	done: Schema.NullOr(
		Schema.Struct({
			/** Epoch ms. */
			at: Schema.Finite,
			by: Schema.Struct({ id: UserId, name: Schema.NullOr(Schema.String) }),
		}),
	),
})
export type AgentFeedbackReport = typeof AgentFeedbackReport.Type

/** `<createdAt ms>:<report id>` of the last report on the previous page. */
const AgentFeedbackCursor = Schema.String.check(
	Schema.isPattern(/^\d{1,13}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
)

export const AgentFeedbackListQuery = Schema.Struct({
	/** Absent lists open and done reports. */
	status: Schema.optional(AgentFeedbackStatus),
	kind: Schema.optional(AgentFeedbackKind),
	impact: Schema.optional(AgentFeedbackImpact),
	/** Part of anything the agent wrote: summary, tool, endpoint or page, reason or details. */
	search: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
	organizationId: Schema.optional(OrgId),
	cursor: Schema.optional(AgentFeedbackCursor),
	limit: Schema.optional(
		Schema.FiniteFromString.check(
			Schema.isInt(),
			Schema.isBetween({ minimum: 1, maximum: PAGE_LIMIT_MAX }),
		),
	),
})
export type AgentFeedbackListQuery = typeof AgentFeedbackListQuery.Type

/** Newest first. `nextCursor` is null on the last page. */
export const AgentFeedbackListResponse = Schema.Struct({
	reports: Schema.Array(AgentFeedbackReport),
	nextCursor: Schema.NullOr(Schema.String),
})
export type AgentFeedbackListResponse = typeof AgentFeedbackListResponse.Type

export const AgentFeedbackUpdateRequest = Schema.Struct({ status: AgentFeedbackStatus })
export type AgentFeedbackUpdateRequest = typeof AgentFeedbackUpdateRequest.Type

export const AgentFeedbackUpdateResponse = Schema.Struct({
	id: AgentFeedbackId,
	status: AgentFeedbackStatus,
})

export class AgentFeedbackNotFoundError extends HttpTaggedError<AgentFeedbackNotFoundError>()(
	"@maple/http/errors/AgentFeedbackNotFoundError",
	{ feedbackId: AgentFeedbackId, message: Schema.String },
	{
		status: 404,
		code: "agent_feedback_not_found",
		title: "Report not found",
		message: "No such report.",
		param: "id",
		retry: "never",
		recovery: "none",
		exposure: "redacted",
	},
) {}

export class AgentFeedbackTriageApiGroup extends HttpApiGroup.make("agentFeedbackTriage")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: AgentFeedbackListQuery,
			success: AgentFeedbackListResponse,
			error: [AgentFeedbackPersistenceError, AgentFeedbackTriageForbiddenError],
		}).annotate(AuditedRead, "agent_feedback.read"),
	)
	.add(
		HttpApiEndpoint.patch("update", "/:id", {
			params: { id: AgentFeedbackId },
			payload: AgentFeedbackUpdateRequest,
			success: AgentFeedbackUpdateResponse,
			error: [
				AgentFeedbackPersistenceError,
				AgentFeedbackTriageForbiddenError,
				AgentFeedbackNotFoundError,
			],
		}),
	)
	.prefix("/internal/agent-feedback")
	.middleware(SessionAuthorization)
	.annotate(EndpointAccess, requires("agent_feedback:triage")) {}
