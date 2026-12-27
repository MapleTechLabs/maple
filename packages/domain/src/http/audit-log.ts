import { Context, Schema } from "effect"
import { HttpTaggedError } from "./error-policy"

/**
 * Who performed an audited action. `user` is a dashboard session, `api_key` a
 * v1/v2 public-API credential, `agent` a registered LLM agent acting over MCP
 * or the agent answering for a linked chat platform, and `system` Maple itself
 * (crons, sweeps, lifecycle automation, its own unattended passes).
 */
export const AuditActorType = Schema.Literals(["user", "api_key", "agent", "system"]).annotate({
	identifier: "@maple/AuditActorType",
	title: "Audit Actor Type",
})
export type AuditActorType = typeof AuditActorType.Type

/**
 * Which surface the audited request arrived through. `chat_platform` is a chat
 * platform Maple answers in: the person who asked holds an identity of that
 * platform's, not a Maple one, so the entry names the connector's agent actor
 * and carries the external identity as metadata.
 */
export const AuditLogSource = Schema.Literals([
	"dashboard",
	"api",
	"mcp",
	"chat_platform",
	"system",
]).annotate({
	identifier: "@maple/AuditLogSource",
	title: "Audit Log Source",
})
export type AuditLogSource = typeof AuditLogSource.Type

/** Whether the action was performed or refused — denied attempts are logged too. */
export const AuditOutcome = Schema.Literals(["allowed", "denied"]).annotate({
	identifier: "@maple/AuditOutcome",
	title: "Audit Outcome",
})
export type AuditOutcome = typeof AuditOutcome.Type

/** Before/after diff of an update, with the touched field names queryable on their own. */
export const AuditChanges = Schema.Struct({
	fields: Schema.Array(Schema.String),
	before: Schema.Record(Schema.String, Schema.Unknown),
	after: Schema.Record(Schema.String, Schema.Unknown),
}).annotate({
	identifier: "@maple/AuditChanges",
	title: "Audit Changes",
})
export type AuditChanges = typeof AuditChanges.Type

/**
 * The audit action a data-read endpoint records. Telemetry (traces, logs,
 * metrics, error events), session replays, the audit log itself and the Maple
 * team's cross-organization feedback list are the surfaces whose reads are recorded — HIPAA audit controls cover access, not
 * only change.
 */
export const AuditReadAction = Schema.Literals([
	"telemetry.read",
	"session_replay.read",
	"audit_log.read",
	"agent_feedback.read",
]).annotate({
	identifier: "@maple/AuditReadAction",
	title: "Audit Read Action",
})
export type AuditReadAction = typeof AuditReadAction.Type

/**
 * Endpoint/group annotation declaring that a call is a data read worth an audit
 * entry. The auth middlewares consult it on every request; an endpoint without
 * it (configuration, billing) records nothing on reads. Declared here, next to
 * the contracts, so "which endpoints audit reads" is visible where the
 * endpoints are.
 */
export class AuditedRead extends Context.Reference<AuditReadAction | undefined>("@maple/http/AuditedRead", {
	defaultValue: () => undefined,
}) {}

export class AuditLogPersistenceError extends HttpTaggedError<AuditLogPersistenceError>()(
	"@maple/http/errors/AuditLogPersistenceError",
	{
		message: Schema.String,
		// Diagnostic only — `exposure: "redacted"` keeps it off the wire.
		cause: Schema.optionalKey(Schema.Defect()),
	},
	{
		status: 503,
		code: "audit_log_unavailable",
		title: "The audit log is temporarily unavailable",
		message: "The audit log is temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}
