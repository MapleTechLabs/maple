import { isAuditAccessAction } from "@maple/domain/audit-actions"
import type { AuditTrailCategory, AuditTrailEvent } from "@maple/domain/audit-trail"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { Array as Arr, Option, Record as Rec } from "effect"
import type { AuditAction, AuditResourceType } from "@maple/domain/audit-actions"
import type { AuditLogEvent } from "@maple/backend-core/audit/audit-event"

/**
 * What each Maple resource's actions are about. Complete on purpose: a new audited resource
 * does not compile until someone decides where it belongs in the trail.
 */
const CATEGORY_BY_RESOURCE = {
	agent: "resource",
	agent_feedback: "other",
	ai_provider_key: "credential",
	enterprise_sso: "authentication",
	alert_destination: "configuration",
	alert_incident: "resource",
	alert_rule: "configuration",
	alert_silence: "configuration",
	alert_maintenance_window: "configuration",
	anomaly_incident: "resource",
	anomaly_settings: "configuration",
	smart_alerts_settings: "configuration",
	retention: "configuration",
	// The only `api` action is a request refused for a scope or role the credential lacks.
	api: "permission",
	api_key: "credential",
	audit_log: "data_access",
	attribute_mapping: "configuration",
	ingest_rule: "configuration",
	source_map: "configuration",
	deployment: "configuration",
	data_source: "configuration",
	dashboard: "resource",
	chat_integration: "configuration",
	// A share link is a grant: it lets someone without an account read the dashboard.
	dashboard_share: "permission",
	device_credential: "credential",
	error_issue: "resource",
	escalation_chain: "configuration",
	alert_flow: "configuration",
	alert_flow_run: "configuration",
	oncall_schedule: "configuration",
	oncall_override: "configuration",
	gcp_connector: "configuration",
	aws_connection: "configuration",
	source: "configuration",
	ingest_key: "credential",
	mcp_connection: "configuration",
	migration: "configuration",
	cli_session: "credential",
	auth: "authentication",
	mcp_tool: "data_access",
	investigation: "resource",
	onboarding_reward: "billing",
	planetscale_integration: "configuration",
	cloudflare_integration: "configuration",
	linear_integration: "configuration",
	// Automatic approval lets the reviewer count toward a merge, so its setup reads as a grant.
	code_review: "permission",
	cost_source: "configuration",
	cost_service_link: "configuration",
	cost_source_key: "credential",
	member: "membership",
	organization: "configuration",
	// A custom role is a set of grants.
	role: "permission",
	recommendation: "resource",
	scrape_target: "configuration",
	uptime_monitor: "configuration",
	slo: "configuration",
	status_page: "resource",
	status_page_component: "resource",
	status_page_incident: "resource",
	security_audit_finding: "resource",
	security_audit_run: "resource",
	repo_scan_finding: "resource",
	security_audit_settings: "configuration",
	security_finding: "resource",
	security_finding_policy: "configuration",
	session_replay: "data_access",
	support_channel: "configuration",
	telemetry: "data_access",
	vercel_integration: "configuration",
	warehouse_settings: "configuration",
	widget_credential: "credential",
} as const satisfies Record<AuditResourceType, AuditTrailCategory>

/** Actions about a secret or a grant on a resource whose other actions are not. */
const CATEGORY_BY_ACTION = {
	"source.rolled": "credential",
	"status_page.break_glass_rotated": "credential",
	"enterprise_sso.directory_key_rotated": "credential",
	"enterprise_sso.directory_created": "credential",
	"status_page.break_glass_revoked": "credential",
	"status_page.password_set": "credential",
	"status_page.password_removed": "credential",
	"planetscale_integration.metrics_token_set": "credential",
	"mcp_connection.granted": "credential",
	"mcp_connection.revoked": "credential",
	// The link is standing authority to act as the member from the chat platform.
	"chat_integration.identity_link_started": "permission",
	"chat_integration.identity_unlinked": "permission",
} as const satisfies Partial<Record<AuditAction, AuditTrailCategory>>

const isAuditResourceType = (type: string): type is AuditResourceType =>
	Rec.has<string, AuditTrailCategory>(CATEGORY_BY_RESOURCE, type)

/** An entry from a build that knew a resource this one does not lands in `other`. */
const categoryOf = (event: AuditLogEvent): AuditTrailCategory =>
	Rec.get<string, AuditTrailCategory>(CATEGORY_BY_ACTION, event.action).pipe(
		Option.getOrElse(() =>
			event.resourceType !== undefined && isAuditResourceType(event.resourceType)
				? CATEGORY_BY_RESOURCE[event.resourceType]
				: "other",
		),
	)

/** The actor's id in the public form the rest of the product shows. */
const actorOf = (event: AuditLogEvent): AuditTrailEvent["actor"] => {
	const name = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(event.actorLabel), (actorLabel) => ({ name: actorLabel })),
	)
	switch (event.actorType) {
		case "user":
			return {
				type: "user",
				...Option.match(Option.fromUndefinedOr(event.userId), {
					onNone: () => undefined,
					onSome: (userId) => ({ id: userId }),
				}),
				...name,
			}
		case "api_key":
			return {
				type: "service",
				...Option.match(Option.fromUndefinedOr(event.apiKeyId), {
					onNone: () => undefined,
					onSome: (apiKeyId) => ({ id: encodePublicId(PublicIdPrefixes.apiKey, apiKeyId) }),
				}),
				...name,
			}
		case "agent":
			return {
				type: "service",
				...Option.match(Option.fromUndefinedOr(event.actorId), {
					onNone: () => undefined,
					onSome: (actorId) => ({ id: encodePublicId(PublicIdPrefixes.actor, actorId) }),
				}),
				...name,
			}
		case "system":
			return { type: "system", ...name }
	}
}

/** What the trail's detail view shows of a Maple entry beyond the shared columns. */
const rawOf = (event: AuditLogEvent): Record<string, unknown> => ({
	source: event.source,
	...Option.match(Option.fromUndefinedOr(event.affectedUserId), {
		onNone: () => undefined,
		onSome: (affectedUserId) => ({ affectedUserId }),
	}),
	...Option.match(Option.fromUndefinedOr(event.changes), {
		onNone: () => undefined,
		onSome: (changes) => ({ changes }),
	}),
	...Option.match(Option.fromUndefinedOr(event.metadata), {
		onNone: () => undefined,
		onSome: (metadata) => ({ metadata }),
	}),
	...Option.match(Option.fromUndefinedOr(event.requestId), {
		onNone: () => undefined,
		onSome: (requestId) => ({ requestId }),
	}),
})

/** A refused API request has no resource: what it was aimed at is its method and path. */
const requestName = (event: AuditLogEvent): string | undefined => {
	const method = event.metadata?.["method"]
	const path = event.metadata?.["path"]
	return event.action === "api.request" && typeof method === "string" && typeof path === "string"
		? `${method} ${path}`
		: undefined
}

/**
 * Maple's own audit entry as a trail event, or null for one the trail leaves out: an allowed
 * read, tool call or SQL run. A heavy agent user writes hundreds a day, and they would bury
 * every other platform's events. They stay in `audit_log`.
 */
const mapleAuditTrailEvent = (event: AuditLogEvent): AuditTrailEvent | null => {
	if (isAuditAccessAction(event.action) && event.outcome !== "denied") return null
	// A membership change names the member it happened to, not a resource id.
	const targetId = event.resourceId ?? event.affectedUserId
	const targetName = requestName(event)
	const target =
		event.resourceType !== undefined || targetId !== undefined
			? {
					...Option.match(Option.fromUndefinedOr(event.resourceType), {
						onNone: () => undefined,
						onSome: (resourceType) => ({ type: resourceType }),
					}),
					...Option.match(Option.fromUndefinedOr(targetId), {
						onNone: () => undefined,
						onSome: (targetId) => ({ id: targetId }),
					}),
					...Option.match(Option.fromUndefinedOr(targetName), {
						onNone: () => undefined,
						onSome: (targetName) => ({ name: targetName }),
					}),
				}
			: undefined
	return {
		provider: "maple",
		// The entry's public id, the one the Settings audit log shows and looks up.
		providerEventId: encodePublicId(PublicIdPrefixes.auditLogEntry, event.id),
		occurredAtMs: event.occurredAtMs,
		actor: actorOf(event),
		action: event.action,
		category: categoryOf(event),
		outcome: event.outcome === "denied" ? "denied" : "success",
		...Option.match(Option.fromUndefinedOr(event.denialReason), {
			onNone: () => undefined,
			onSome: (denialReason) => ({ outcomeReason: denialReason }),
		}),
		...Option.match(Option.fromUndefinedOr(target), {
			onNone: () => undefined,
			onSome: (target) => ({ target }),
		}),
		...Option.match(Option.fromUndefinedOr(event.originIp), {
			onNone: () => undefined,
			onSome: (originIp) => ({ originIp }),
		}),
		...Option.match(Option.fromUndefinedOr(event.originCountry), {
			onNone: () => undefined,
			onSome: (originCountry) => ({ originCountry }),
		}),
		raw: rawOf(event),
	}
}

/** The trail events for a batch of Maple's own audit entries. */
export const mapleAuditTrailEvents = (events: ReadonlyArray<AuditLogEvent>): ReadonlyArray<AuditTrailEvent> =>
	Arr.flatMap(events, (event) => {
		const trailEvent = mapleAuditTrailEvent(event)
		return trailEvent === null ? [] : [trailEvent]
	})
