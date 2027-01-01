import { ErrorIssueEventType } from "./http/errors"
import { type PublicIdPrefix, PublicIdPrefixes } from "./http/v2/public-id"
import { Array as Arr, Record as Rec, String as Str } from "effect"

/**
 * Every audited action in Maple, grouped by the resource it acts on.
 *
 * The key is both the `resource_type` stored on the row and the `<resource>`
 * half of the `<resource>.<verb>` action string, so the two can never disagree.
 * `prefix` is the public-ID prefix the resource's internal ID is encoded with;
 * resources that are org-singletons (`ingest_key`, `anomaly_settings`) or carry
 * no resource at all (`api`) omit it, and passing a `resourceId` for one of
 * those is a type error.
 *
 * Adding an entry here is what makes `record({ action: "<resource>.<verb>" })`
 * compile: a typo, or an action recorded before it is declared, fails the build.
 */
export const AuditResources = {
	agent: { prefix: PublicIdPrefixes.actor, verbs: ["registered"] },
	/** Feedback about Maple sent by an agent; kind and agent type are in `metadata`. */
	agent_feedback: {
		prefix: PublicIdPrefixes.agentFeedback,
		verbs: ["submitted", "completed", "reopened", "read"],
	},
	/** Org-singleton OpenRouter key the org's AI turns run on; the key is never in `changes`. */
	ai_provider_key: { verbs: ["updated", "deleted"] },
	alert_destination: {
		prefix: PublicIdPrefixes.alertDestination,
		verbs: ["created", "updated", "deleted", "disabled"],
	},
	alert_incident: {
		prefix: PublicIdPrefixes.alertIncident,
		verbs: ["acknowledged", "unacknowledged", "resolved"],
	},
	alert_rule: { prefix: PublicIdPrefixes.alertRule, verbs: ["created", "updated", "deleted"] },
	alert_silence: { prefix: PublicIdPrefixes.alertSilence, verbs: ["created", "updated", "ended"] },
	alert_maintenance_window: {
		prefix: PublicIdPrefixes.alertMaintenanceWindow,
		verbs: ["created", "updated", "deleted"],
	},
	anomaly_incident: { prefix: PublicIdPrefixes.anomalyIncident, verbs: ["resolved"] },
	/** Org-singleton settings, no resource id. */
	anomaly_settings: { verbs: ["updated"] },
	/** Where Smart Alerts sends pages and warnings. Org-singleton settings, no resource id. */
	smart_alerts_settings: { verbs: ["updated"] },
	/** The organization's retention, or one source's (`source_updated`, the source id in `metadata`). */
	retention: { verbs: ["updated", "source_updated"] },
	/** Refused requests, recorded by the auth layers; the route is in `metadata`. */
	api: { verbs: ["request"] },
	api_key: { prefix: PublicIdPrefixes.apiKey, verbs: ["created", "rolled", "revoked"] },
	/** Reads of the organization's audit log, recorded by the auth layers via `AuditedRead`. */
	audit_log: { verbs: ["read"] },
	attribute_mapping: {
		prefix: PublicIdPrefixes.attributeMapping,
		verbs: ["created", "updated", "deleted"],
	},
	ingest_rule: { prefix: PublicIdPrefixes.ingestRule, verbs: ["created", "updated", "deleted"] },
	/** An uploaded JavaScript source map; its path and release are in `metadata`. */
	source_map: { prefix: PublicIdPrefixes.sourceMap, verbs: ["uploaded", "deleted"] },
	deployment: { prefix: PublicIdPrefixes.deployment, verbs: ["recorded"] },
	/** External data sources; `metadata` says whether a secret changed, never its value. */
	data_source: {
		prefix: PublicIdPrefixes.dataSource,
		verbs: ["created", "updated", "deleted", "tested", "catalog_refreshed", "catalog_curated"],
	},
	dashboard: {
		prefix: PublicIdPrefixes.dashboard,
		verbs: ["created", "updated", "deleted", "version_restored"],
	},
	/**
	 * Chat workspaces linked to the org. `install_started` is the admin action
	 * Maple sees; the platform's callback completes the link. `metadata` names
	 * the connector; the platform is a value here, never part of the action.
	 *
	 * `identity_*` are the per-member half: one person binding their own chat
	 * account to their Maple user, which is standing authority to act as them from
	 * the chat platform. `identity_link_started` records the member starting it, the
	 * platform's callback completes it, and neither carries a resource id: the
	 * subject of both is the actor.
	 */
	chat_integration: {
		prefix: PublicIdPrefixes.chatWorkspace,
		verbs: [
			"install_started",
			"settings_updated",
			"features_updated",
			"uninstalled",
			"identity_link_started",
			"identity_unlinked",
		],
	},
	dashboard_share: {
		prefix: PublicIdPrefixes.dashboardShare,
		verbs: ["created", "rotated", "deleted", "revoked"],
	},
	/** A device-held key registered for the mobile widgets (DPoP); keyed by installation. */
	device_credential: { prefix: PublicIdPrefixes.deviceCredential, verbs: ["registered", "revoked"] },
	/** Verbs mirror the issue event types: `recordEvent` audits every one it attributes. */
	error_issue: { prefix: PublicIdPrefixes.errorIssue, verbs: ErrorIssueEventType.literals },
	/** Org-singleton SSO and SCIM setup; secrets (OIDC client secret, SCIM token) are never in `changes`. */
	enterprise_sso: {
		verbs: [
			"domain_added",
			"domain_verified",
			"domain_removed",
			"connection_created",
			"connection_updated",
			"connection_enforced",
			"connection_relaxed",
			"connection_deleted",
			"directory_created",
			"directory_key_rotated",
			"directory_paused",
			"directory_resumed",
			"directory_deleted",
			"role_mapping_updated",
			"bypass_added",
			"bypass_removed",
		],
	},
	escalation_chain: {
		prefix: PublicIdPrefixes.escalationChain,
		verbs: ["created", "updated", "deleted"],
	},
	alert_flow: {
		prefix: PublicIdPrefixes.alertFlow,
		verbs: ["created", "updated", "deleted"],
	},
	alert_flow_run: {
		prefix: PublicIdPrefixes.alertFlowRun,
		verbs: ["cancelled"],
	},
	oncall_schedule: {
		prefix: PublicIdPrefixes.oncallSchedule,
		verbs: ["created", "updated", "deleted", "calendar_feed_created", "calendar_feed_deleted"],
	},
	oncall_override: {
		prefix: PublicIdPrefixes.oncallOverride,
		verbs: ["created", "deleted"],
	},
	/**
	 * One connected Google Cloud scope; the scope and what it collects are in `metadata`.
	 * `push_secret_read` is a render of its scripts, which carry the push secret; the secret is never recorded.
	 */
	gcp_connector: {
		prefix: PublicIdPrefixes.gcpConnector,
		verbs: ["created", "updated", "removal_confirmed", "deleted", "push_secret_read"],
	},
	/**
	 * One connected AWS account; the account and its modules are in `metadata`. `stream_key_read` and
	 * `events_key_read` are a setup that carried the metric stream's access key or the key its
	 * findings arrive with; the keys themselves are never recorded.
	 */
	aws_connection: {
		prefix: PublicIdPrefixes.awsConnection,
		verbs: ["created", "updated", "deleted", "stream_key_read", "events_key_read", "events_key_rotated"],
	},
	/** Anything that sends data; a token source's secret is never in `changes`. */
	source: {
		prefix: PublicIdPrefixes.source,
		verbs: ["created", "updated", "paused", "resumed", "rolled", "deleted"],
	},
	/**
	 * Org-singleton public/private pair; which one rolled is in `metadata`.
	 * `private_read` records reading the private key, never the key itself.
	 */
	ingest_key: { verbs: ["rolled", "private_read"] },
	/** An MCP client's OAuth grant; the client and the member who approved it are in `metadata`. */
	mcp_connection: { prefix: PublicIdPrefixes.mcpConnection, verbs: ["granted", "revoked"] },
	/** A move from other tools; what changed is in `metadata`. */
	migration: { prefix: PublicIdPrefixes.migration, verbs: ["started", "updated", "finished", "stopped"] },
	/** A `maple auth login` approved in the dashboard; the device name is in `metadata`. */
	cli_session: { verbs: ["approved"] },
	/** A session someone else signed in to as this member; the impersonator and session are in `metadata`. */
	auth: { verbs: ["impersonation"] },
	/**
	 * Every MCP tool invocation, whichever surface drove it (MCP transport, the
	 * in-app chat, workflows, internal RPC). The tool and its parameters are in
	 * `metadata`; a tool that also mutates a resource records that action too.
	 */
	mcp_tool: { verbs: ["called"] },
	investigation: {
		prefix: PublicIdPrefixes.investigation,
		verbs: ["created", "restarted", "status_changed"],
	},
	/** Org-singleton credit; the amount is in `metadata`. */
	onboarding_reward: { verbs: ["claimed"] },
	/**
	 * Org-singleton connections. `*_started` is the admin action Maple sees; the
	 * OAuth round trip completes at the provider's callback. `webhook_secret_read` is a
	 * read of the webhook configuration that returned its signing secret, never the secret.
	 */
	planetscale_integration: {
		verbs: [
			"connect_started",
			"organization_selected",
			"metrics_token_set",
			"features_updated",
			"disconnected",
			"webhook_secret_read",
		],
	},
	/** Org-singleton connection; per-account zone choices ride in `metadata`. */
	cloudflare_integration: { verbs: ["zones_updated", "features_updated"] },
	/** Org-singleton connection; the switches it saved ride in `metadata`. */
	linear_integration: { verbs: ["features_updated"] },
	/**
	 * Pull request review setup: a repository switched on or off, its rules, and the organization's
	 * defaults. `metadata` names the repository and says whether automatic approval is on.
	 */
	code_review: {
		verbs: ["repository_enabled", "repository_disabled", "repository_rules_updated", "settings_updated"],
	},
	/** A provider key the org's spend is read with, one per provider; the key is never in `changes`. */
	cost_source_key: { verbs: ["updated", "deleted"] },
	/** A cost source that reads through a connection the org already has; which one is in `metadata`. */
	cost_source: { verbs: ["created", "deleted"] },
	/** Which telemetry service a resource, cloud service or account's cost counts toward. */
	cost_service_link: { verbs: ["updated", "deleted"] },
	/**
	 * Org membership, learned from Clerk's webhook; the web app changes members
	 * in Clerk directly, so nothing reaches Maple's own API. The member is the
	 * entry's `affected_user`; no prefix, since Clerk IDs are already public.
	 */
	member: { verbs: ["added", "role_changed", "removed"] },
	/**
	 * The org itself. No prefix: every row already carries `org_id`, and a
	 * deleted org has no public ID left to resolve.
	 */
	organization: { verbs: ["deleted", "region_chosen"] },
	/**
	 * A custom role, defined in the Clerk organization's metadata. No prefix: its `role_…` id is
	 * already public, so it travels in `metadata` with the name.
	 */
	role: { verbs: ["created", "updated", "deleted"] },
	recommendation: { prefix: PublicIdPrefixes.recommendation, verbs: ["dismissed", "reopened"] },
	scrape_target: { prefix: PublicIdPrefixes.scrapeTarget, verbs: ["created", "updated", "deleted"] },
	uptime_monitor: { prefix: PublicIdPrefixes.uptimeMonitor, verbs: ["created", "updated", "deleted"] },
	slo: { prefix: PublicIdPrefixes.slo, verbs: ["created", "updated", "deleted"] },
	/**
	 * A public status page; component reorders, break-glass token and custom domain changes are
	 * page-level (the hostname is in `metadata`).
	 */
	status_page: {
		prefix: PublicIdPrefixes.statusPage,
		verbs: [
			"created",
			"updated",
			"deleted",
			"published",
			"components_reordered",
			"config_applied",
			"break_glass_rotated",
			"break_glass_revoked",
			"custom_domain_set",
			"custom_domain_removed",
			"password_set",
			"password_removed",
		],
	},
	status_page_component: {
		prefix: PublicIdPrefixes.statusPageComponent,
		verbs: ["created", "updated", "deleted"],
	},
	/** A customer-facing incident or maintenance; `update_posted` is a public update on its timeline. */
	status_page_incident: {
		prefix: PublicIdPrefixes.statusPageIncident,
		verbs: ["created", "updated", "deleted", "update_posted"],
	},
	/** A person's triage of a security audit finding; target, fingerprint, status and reason in `metadata`. */
	security_audit_finding: { verbs: ["triaged"] },
	/**
	 * A person's triage of a repository scan finding (a secret or an infrastructure misconfiguration);
	 * the finding, its repository, the status before and after and the reason in `metadata`.
	 */
	repo_scan_finding: { verbs: ["triaged"] },
	/** An admin stopping an in-progress security audit run; target and run id in `metadata`. */
	security_audit_run: { verbs: ["cancelled"] },
	/** An admin changing the org's audit spend limit or default models; the new values in `metadata`. */
	security_audit_settings: { verbs: ["updated"] },
	/** A finding's owner or due date set by hand, or its issue filed; details in `metadata`. */
	security_finding: { verbs: ["triaged", "ticket_created", "ticket_unlinked"] },
	/** The org's finding due-date policy and overdue notice destinations; new values in `metadata`. */
	security_finding_policy: { verbs: ["updated"] },
	/**
	 * Reads of recorded browser sessions, the surface most likely to carry
	 * end-user data. Recorded by the auth layers from the `AuditedRead` annotation.
	 */
	session_replay: { verbs: ["read"] },
	/** Org-singleton shared Slack channel; the invited email is in `metadata`. */
	support_channel: { verbs: ["created", "invite_sent"] },
	/**
	 * Reads of traces, logs, metrics and error events (`read`, from the
	 * `AuditedRead` annotation on the endpoint) and every raw SQL statement run
	 * against the warehouse (`sql_executed`, with the statement in `metadata`).
	 */
	telemetry: { verbs: ["read", "sql_executed"] },
	/** Org-singleton BYO-ClickHouse connection; holds warehouse credentials. */
	/** Org-singleton Vercel team connection; the team and what the drains forward are in `metadata`. */
	vercel_integration: { verbs: ["connected", "updated", "disconnected"] },
	warehouse_settings: { verbs: ["updated", "deleted", "schema_applied"] },
	/** Short-lived device credentials for the mobile widget; keyed by installation. */
	widget_credential: { verbs: ["minted", "revoked"] },
} as const satisfies Record<string, AuditResourceDefinition>

interface AuditResourceDefinition {
	readonly prefix?: PublicIdPrefix
	readonly verbs: ReadonlyArray<string>
}

export type AuditResourceType = keyof typeof AuditResources

/** `<resource>.<verb>` for every declared pair: the closed set of audit actions. */
export type AuditAction = {
	[K in AuditResourceType]: `${K}.${(typeof AuditResources)[K]["verbs"][number]}`
}[AuditResourceType]

/** What each kind of resource is called in the UI. */
export const AuditResourceLabels = {
	agent: "Agent",
	agent_feedback: "Agent feedback",
	ai_provider_key: "AI provider key",
	alert_destination: "Alert destination",
	alert_incident: "Alert incident",
	alert_rule: "Alert rule",
	enterprise_sso: "SSO and SCIM",
	escalation_chain: "Escalation chain",
	alert_flow: "Alert flow",
	alert_flow_run: "Alert flow run",
	oncall_schedule: "On-call schedule",
	oncall_override: "On-call override",
	alert_silence: "Alert silence",
	alert_maintenance_window: "Maintenance window",
	anomaly_incident: "Anomaly",
	anomaly_settings: "Anomaly detection",
	smart_alerts_settings: "Smart Alerts",
	retention: "Retention",
	api: "API",
	api_key: "API key",
	audit_log: "Audit log",
	attribute_mapping: "Attribute mapping",
	ingest_rule: "Ingest rule",
	source_map: "Source map",
	deployment: "Deployment",
	data_source: "Data source",
	dashboard: "Dashboard",
	chat_integration: "Chat integration",
	dashboard_share: "Dashboard share",
	device_credential: "Device credential",
	error_issue: "Issue",
	gcp_connector: "Google Cloud connector",
	aws_connection: "AWS connection",
	ingest_key: "Ingest key",
	mcp_connection: "MCP connection",
	migration: "Migration",
	cli_session: "CLI session",
	auth: "Sign-in",
	mcp_tool: "Tool",
	investigation: "Investigation",
	onboarding_reward: "Onboarding reward",
	planetscale_integration: "PlanetScale integration",
	cloudflare_integration: "Cloudflare integration",
	linear_integration: "Linear integration",
	code_review: "Code review",
	cost_source_key: "Cost source key",
	cost_source: "Cost source",
	cost_service_link: "Cost service link",
	member: "Member",
	organization: "Organization",
	role: "Role",
	recommendation: "Recommendation",
	scrape_target: "Scrape target",
	uptime_monitor: "Uptime monitor",
	slo: "SLO",
	status_page: "Status page",
	status_page_component: "Status page component",
	status_page_incident: "Status page incident",
	security_audit_finding: "Security audit finding",
	security_audit_run: "Security audit run",
	repo_scan_finding: "Repository scan finding",
	security_audit_settings: "Security audit settings",
	security_finding: "Security finding",
	security_finding_policy: "Security finding due-date policy",
	source: "Source",
	session_replay: "Session replay",
	support_channel: "Support channel",
	telemetry: "Telemetry",
	vercel_integration: "Vercel integration",
	warehouse_settings: "Warehouse connection",
	widget_credential: "Widget credential",
} as const satisfies Record<AuditResourceType, string>

/** A sentence-case label per audited action; the type makes a missing one a build error. */
export const AuditActionLabels = {
	"agent.registered": "Registered agent",
	"agent_feedback.submitted": "Sent feedback",
	"agent_feedback.completed": "Marked agent feedback done",
	"agent_feedback.reopened": "Reopened agent feedback",
	"agent_feedback.read": "Read agent feedback across organizations",
	"ai_provider_key.updated": "Updated AI provider key",
	"ai_provider_key.deleted": "Removed AI provider key",
	"alert_destination.created": "Created alert destination",
	"alert_destination.updated": "Updated alert destination",
	"alert_destination.deleted": "Deleted alert destination",
	"alert_destination.disabled": "Disabled alert destination",
	"alert_incident.acknowledged": "Acknowledged alert incident",
	"alert_incident.unacknowledged": "Unacknowledged alert incident",
	"alert_incident.resolved": "Resolved alert incident",
	"alert_rule.created": "Created alert rule",
	"alert_rule.updated": "Updated alert rule",
	"alert_rule.deleted": "Deleted alert rule",
	"enterprise_sso.domain_added": "Added SSO domain",
	"enterprise_sso.domain_verified": "Verified SSO domain",
	"enterprise_sso.domain_removed": "Removed SSO domain",
	"enterprise_sso.connection_created": "Connected identity provider",
	"enterprise_sso.connection_updated": "Updated identity provider",
	"enterprise_sso.connection_enforced": "Enforced SSO",
	"enterprise_sso.connection_relaxed": "Stopped enforcing SSO",
	"enterprise_sso.connection_deleted": "Removed identity provider",
	"enterprise_sso.directory_created": "Set up SCIM provisioning",
	"enterprise_sso.directory_key_rotated": "Rolled SCIM token",
	"enterprise_sso.directory_paused": "Paused SCIM provisioning",
	"enterprise_sso.directory_resumed": "Resumed SCIM provisioning",
	"enterprise_sso.directory_deleted": "Removed SCIM provisioning",
	"enterprise_sso.role_mapping_updated": "Updated SCIM role mapping",
	"enterprise_sso.bypass_added": "Added SSO bypass user",
	"enterprise_sso.bypass_removed": "Removed SSO bypass user",
	"escalation_chain.created": "Created escalation chain",
	"escalation_chain.updated": "Updated escalation chain",
	"escalation_chain.deleted": "Deleted escalation chain",
	"alert_flow.created": "Created alert flow",
	"alert_flow.updated": "Updated alert flow",
	"alert_flow.deleted": "Deleted alert flow",
	"alert_flow_run.cancelled": "Cancelled alert flow run",
	"oncall_schedule.created": "Created on-call schedule",
	"oncall_schedule.updated": "Updated on-call schedule",
	"oncall_schedule.deleted": "Deleted on-call schedule",
	"oncall_override.created": "Created on-call override",
	"oncall_override.deleted": "Deleted on-call override",
	"oncall_schedule.calendar_feed_created": "Created on-call calendar link",
	"oncall_schedule.calendar_feed_deleted": "Turned off on-call calendar link",
	"alert_silence.created": "Silenced alerts",
	"alert_silence.updated": "Updated alert silence",
	"alert_silence.ended": "Ended alert silence",
	"alert_maintenance_window.created": "Created maintenance window",
	"alert_maintenance_window.updated": "Updated maintenance window",
	"alert_maintenance_window.deleted": "Deleted maintenance window",
	"anomaly_incident.resolved": "Resolved anomaly",
	"anomaly_settings.updated": "Updated anomaly detection",
	"smart_alerts_settings.updated": "Changed where Smart Alerts sends notifications",
	"retention.updated": "Changed retention",
	"retention.source_updated": "Changed a source's retention",
	"api.request": "Made API request",
	"api_key.created": "Created API key",
	"api_key.rolled": "Rolled API key",
	"api_key.revoked": "Revoked API key",
	"audit_log.read": "Read audit log",
	"attribute_mapping.created": "Created attribute mapping",
	"attribute_mapping.updated": "Updated attribute mapping",
	"attribute_mapping.deleted": "Deleted attribute mapping",
	"ingest_rule.created": "Created ingest rule",
	"source_map.uploaded": "Uploaded source map",
	"source_map.deleted": "Deleted source map",
	"deployment.recorded": "Recorded deployment",
	"ingest_rule.updated": "Updated ingest rule",
	"ingest_rule.deleted": "Deleted ingest rule",
	"data_source.created": "Connected data source",
	"data_source.updated": "Updated data source",
	"data_source.deleted": "Deleted data source",
	"data_source.tested": "Tested data source",
	"data_source.catalog_refreshed": "Refreshed data source catalog",
	"data_source.catalog_curated": "Curated data source catalog entry",
	"dashboard.created": "Created dashboard",
	"dashboard.updated": "Updated dashboard",
	"dashboard.deleted": "Deleted dashboard",
	"dashboard.version_restored": "Restored dashboard version",
	"chat_integration.install_started": "Started chat integration install",
	"chat_integration.settings_updated": "Updated chat integration",
	"chat_integration.features_updated": "Changed what the chat bot does",
	"chat_integration.uninstalled": "Uninstalled chat integration",
	"chat_integration.identity_link_started": "Started linking chat account",
	"chat_integration.identity_unlinked": "Unlinked chat account",
	"dashboard_share.created": "Shared dashboard",
	"dashboard_share.rotated": "Rotated dashboard share link",
	"dashboard_share.deleted": "Removed dashboard share link",
	"dashboard_share.revoked": "Revoked dashboard share link",
	"device_credential.registered": "Registered device key",
	"device_credential.revoked": "Revoked device key",
	"error_issue.created": "Created issue",
	"error_issue.state_change": "Changed issue status",
	"error_issue.assignment": "Assigned issue",
	"error_issue.claim": "Claimed issue",
	"error_issue.release": "Released issue",
	"error_issue.lease_expired": "Issue claim expired",
	"error_issue.comment": "Commented on issue",
	"error_issue.agent_note": "Added agent note to issue",
	"error_issue.fix_proposed": "Proposed fix for issue",
	"error_issue.regression": "Issue regressed",
	"error_issue.snooze": "Snoozed issue",
	"error_issue.unsnooze": "Unsnoozed issue",
	"error_issue.ai_triage": "Triaged issue with AI",
	"error_issue.anomaly_linked": "Linked anomaly to issue",
	"error_issue.severity_change": "Changed issue severity",
	"error_issue.pr_linked": "Linked pull request to issue",
	"error_issue.pr_unlinked": "Unlinked pull request from issue",
	"error_issue.pr_merged": "Merged linked pull request",
	"error_issue.verification_started": "Started fix verification",
	"error_issue.verification_verdict": "Recorded fix verification result",
	"error_issue.merge": "Merged issues",
	"error_issue.unmerge": "Unmerged issue",
	"gcp_connector.created": "Connected Google Cloud",
	"gcp_connector.updated": "Updated Google Cloud connector",
	"gcp_connector.removal_confirmed": "Confirmed Google Cloud resources removed",
	"gcp_connector.deleted": "Removed Google Cloud connector",
	"gcp_connector.push_secret_read": "Read Google Cloud push secret",
	"aws_connection.created": "Connected AWS",
	"aws_connection.updated": "Updated AWS connection",
	"aws_connection.deleted": "Removed AWS connection",
	"aws_connection.stream_key_read": "Read AWS stream access key",
	"aws_connection.events_key_read": "Read AWS events key",
	"aws_connection.events_key_rotated": "Rotated AWS events key",
	"ingest_key.rolled": "Rolled ingest key",
	"ingest_key.private_read": "Read private ingest key",
	"source.created": "Created source",
	"source.updated": "Updated source",
	"source.paused": "Paused source",
	"source.resumed": "Resumed source",
	"source.rolled": "Rolled source token",
	"source.deleted": "Deleted source",
	"mcp_connection.granted": "Granted MCP connection",
	"mcp_connection.revoked": "Revoked MCP connection",
	"migration.started": "Started migration",
	"migration.updated": "Changed migration",
	"migration.finished": "Finished migration",
	"migration.stopped": "Stopped migration",
	"cli_session.approved": "Approved CLI login",
	"auth.impersonation": "Signed in as this member",
	"mcp_tool.called": "Called tool",
	"investigation.created": "Started investigation",
	"investigation.restarted": "Restarted investigation",
	"investigation.status_changed": "Changed investigation status",
	"onboarding_reward.claimed": "Claimed onboarding reward",
	"planetscale_integration.connect_started": "Started PlanetScale connection",
	"planetscale_integration.organization_selected": "Selected PlanetScale organization",
	"planetscale_integration.metrics_token_set": "Set PlanetScale metrics token",
	"planetscale_integration.features_updated": "Changed what PlanetScale collects",
	"planetscale_integration.disconnected": "Disconnected PlanetScale",
	"planetscale_integration.webhook_secret_read": "Read PlanetScale webhook secret",
	"cloudflare_integration.zones_updated": "Updated Cloudflare zones",
	"cloudflare_integration.features_updated": "Changed what Cloudflare collects",
	"linear_integration.features_updated": "Changed what Maple does in Linear",
	"code_review.repository_enabled": "Turned on code review for a repository",
	"code_review.repository_disabled": "Turned off code review for a repository",
	"code_review.repository_rules_updated": "Changed a repository's code review rules",
	"code_review.settings_updated": "Changed the organization's code review settings",
	"cost_source_key.updated": "Updated cost source key",
	"cost_source_key.deleted": "Removed cost source key",
	"cost_source.created": "Added cost source",
	"cost_source.deleted": "Removed cost source",
	"cost_service_link.updated": "Linked cost to a service",
	"cost_service_link.deleted": "Removed a cost service link",
	"member.added": "Added member",
	"member.role_changed": "Changed member role",
	"member.removed": "Removed member",
	"organization.deleted": "Deleted organization",
	"organization.region_chosen": "Chose data region",
	"role.created": "Created role",
	"role.updated": "Updated role",
	"role.deleted": "Deleted role",
	"recommendation.dismissed": "Dismissed recommendation",
	"recommendation.reopened": "Reopened recommendation",
	"scrape_target.created": "Created scrape target",
	"scrape_target.updated": "Updated scrape target",
	"scrape_target.deleted": "Deleted scrape target",
	"uptime_monitor.created": "Created uptime monitor",
	"uptime_monitor.updated": "Updated uptime monitor",
	"uptime_monitor.deleted": "Deleted uptime monitor",
	"slo.created": "Created SLO",
	"slo.updated": "Updated SLO",
	"slo.deleted": "Deleted SLO",
	"status_page.created": "Created status page",
	"status_page.updated": "Updated status page",
	"status_page.deleted": "Deleted status page",
	"status_page.published": "Published status page",
	"status_page.components_reordered": "Reordered status page components",
	"status_page.config_applied": "Applied status page config",
	"status_page.break_glass_rotated": "Rotated status page break-glass token",
	"status_page.break_glass_revoked": "Revoked status page break-glass token",
	"status_page.custom_domain_set": "Set status page custom domain",
	"status_page.custom_domain_removed": "Removed status page custom domain",
	"status_page.password_set": "Set status page password",
	"status_page.password_removed": "Removed status page password",
	"status_page_component.created": "Created status page component",
	"status_page_component.updated": "Updated status page component",
	"status_page_component.deleted": "Deleted status page component",
	"status_page_incident.created": "Created status page incident",
	"status_page_incident.updated": "Updated status page incident",
	"status_page_incident.deleted": "Deleted status page incident",
	"status_page_incident.update_posted": "Posted status page update",
	"security_audit_finding.triaged": "Triaged security audit finding",
	"security_audit_run.cancelled": "Cancelled security audit run",
	"repo_scan_finding.triaged": "Triaged repository scan finding",
	"security_audit_settings.updated": "Updated security audit spend limit and models",
	"security_finding.triaged": "Set a security finding's owner or due date",
	"security_finding.ticket_created": "Filed a Linear issue for a security finding",
	"security_finding.ticket_unlinked": "Unlinked a security finding's Linear issue",
	"security_finding_policy.updated": "Updated security finding due dates",
	"session_replay.read": "Viewed session replay",
	"support_channel.created": "Created support channel",
	"support_channel.invite_sent": "Sent support channel invite",
	"telemetry.read": "Read telemetry",
	"telemetry.sql_executed": "Ran SQL query",
	"vercel_integration.connected": "Connected Vercel",
	"vercel_integration.updated": "Updated Vercel forwarding",
	"vercel_integration.disconnected": "Disconnected Vercel",
	"warehouse_settings.updated": "Updated warehouse connection",
	"warehouse_settings.deleted": "Disconnected warehouse",
	"warehouse_settings.schema_applied": "Applied warehouse schema",
	"widget_credential.minted": "Issued widget credential",
	"widget_credential.revoked": "Revoked widget credential",
} as const satisfies Record<AuditAction, string>

/** Every declared `<resource>.<verb>`, in catalog order. */
export const auditActions = (): ReadonlyArray<string> =>
	Arr.flatMap(Rec.toEntries(AuditResources), ([resource, { verbs }]) =>
		Arr.map(verbs, (verb) => `${resource}.${verb}`),
	)

const isAuditAction = (action: string): action is AuditAction =>
	Rec.has<string, string>(AuditActionLabels, action)
const isAuditResourceType = (type: string): type is AuditResourceType =>
	Rec.has<string, string>(AuditResourceLabels, type)

/**
 * Actions that record access rather than a change: reads, tool calls, SQL runs
 * and API requests. A heavy agent user writes hundreds of these a day. The
 * server filters by them and the web mutes them, so both read this one list.
 */
export const AUDIT_ACCESS_ACTION_SUFFIXES = [
	".read",
	".called",
	".sql_executed",
	".request",
	// Reading a setup or a configuration that carries a key or a secret changes nothing.
	"_key_read",
	"_secret_read",
	".private_read",
] as const

/** True for an access action (see {@link AUDIT_ACCESS_ACTION_SUFFIXES}). */
export const isAuditAccessAction = (action: string): boolean =>
	Arr.some(AUDIT_ACCESS_ACTION_SUFFIXES, (suffix) => Str.endsWith(suffix)(action))

/** True for a resource type that only ever records access, such as a session replay. */
export const isAuditAccessOnlyResource = (type: string): boolean =>
	Arr.some(auditActions(), Str.startsWith(`${type}.`)) &&
	Arr.every(auditActions(), (action) => !Str.startsWith(`${type}.`)(action) || isAuditAccessAction(action))

/** Label for an action string read off a row; null for one this build does not know. */
export const auditActionLabel = (action: string): string | null =>
	isAuditAction(action) ? AuditActionLabels[action] : null

/** Label for a `resource_type` read off a row; null for one this build does not know. */
export const auditResourceLabel = (type: string): string | null =>
	isAuditResourceType(type) ? AuditResourceLabels[type] : null

/**
 * Who called a tool, as the `mcp_tool` Resource column names it. A public MCP call is the
 * customer's own client; every other surface is one of Maple's agents using the same tools.
 */
const MAPLE_AGENT_LABELS = new Map<string, string>([
	["default", "Maple chat"],
	["investigate", "Maple investigation"],
	["pr-review", "Maple code review"],
	["pr-reply", "Maple code review"],
])

/** "Maple code review" for a `ChatMode`; null for a value this build does not know. */
export const mapleAgentLabel = (agent: string): string | null => MAPLE_AGENT_LABELS.get(agent) ?? null

export const auditToolCallerLabel = (surface: string | null, agent: string | null): string => {
	if (surface === null || surface === "mcp") return "MCP tool"
	if (surface === "bot" || surface === "bot_anonymous") return "Maple bot"
	return (agent !== null ? mapleAgentLabel(agent) : null) ?? "Maple agent"
}

const SURFACE_LABELS = new Map<string, string>([
	["mcp", "MCP client"],
	["chat", "Maple agent"],
	["bot", "Maple bot"],
	["bot_anonymous", "Maple bot"],
	["workflow", "Maple agent"],
	["rpc", "Maple internal"],
])

const SQL_CONTEXT_LABELS = new Map<string, string>([
	["mcp.run_sql", "run_sql tool"],
	["rawSql", "Dashboard or SQL editor"],
])

/**
 * A metadata value as the audit detail shows it: the internal codes Maple writes (`surface`,
 * `agent`, a SQL `context`) in words, or null to show the value as recorded.
 */
export const auditMetadataValueLabel = (key: string, value: string): string | null => {
	switch (key) {
		case "surface":
			return SURFACE_LABELS.get(value) ?? null
		case "agent":
			return mapleAgentLabel(value)
		case "context":
			return SQL_CONTEXT_LABELS.get(value) ?? null
		default:
			return null
	}
}
