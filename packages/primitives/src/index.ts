import { Schema } from "effect"

// `Schema.brand` proves the key is one literal; taking its parameter type keeps that check at each call site.
type BrandKey<Id extends string> = Parameters<typeof Schema.brand<Id>>[0]

const MapleId = <const Id extends string>(identifier: BrandKey<Id>, title: string) =>
	Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()).pipe(
		Schema.brand<Id>(identifier),
		Schema.annotate({ identifier, title }),
	)

const MapleUuidId = <const Id extends string>(identifier: BrandKey<Id>, title: string) =>
	Schema.String.check(Schema.isUUID()).pipe(
		Schema.brand<Id>(identifier),
		Schema.annotate({ identifier, title }),
	)

// Telemetry dimension primitives are intentionally permissive (no minLength/trim):
// real OpenTelemetry data legitimately carries empty service namespaces, deployment
// environments, etc., so a strict check would make response decoding throw on live data.
const MapleTelemetry = <const Id extends string>(identifier: BrandKey<Id>, title: string) =>
	Schema.String.pipe(Schema.brand<Id>(identifier), Schema.annotate({ identifier, title }))

export const TraceId = MapleId("@maple/TraceId", "Trace ID")
export type TraceId = Schema.Schema.Type<typeof TraceId>

export const SpanId = MapleId("@maple/SpanId", "Span ID")
export type SpanId = Schema.Schema.Type<typeof SpanId>

export const SessionId = MapleId("@maple/SessionId", "Session ID")
export type SessionId = Schema.Schema.Type<typeof SessionId>

export const OrgId = MapleId("@maple/OrgId", "Org ID")
export type OrgId = Schema.Schema.Type<typeof OrgId>

export const UserId = MapleId("@maple/UserId", "User ID")
export type UserId = Schema.Schema.Type<typeof UserId>

export const RoleName = MapleId("@maple/RoleName", "Role Name")
export type RoleName = Schema.Schema.Type<typeof RoleName>

export const DashboardId = MapleId("@maple/DashboardId", "Dashboard ID")
export type DashboardId = Schema.Schema.Type<typeof DashboardId>

export const DashboardVersionId = MapleUuidId("@maple/DashboardVersionId", "Dashboard Version ID")
export type DashboardVersionId = Schema.Schema.Type<typeof DashboardVersionId>

export const DashboardShareId = MapleId("@maple/DashboardShareId", "Dashboard Share ID")
export type DashboardShareId = Schema.Schema.Type<typeof DashboardShareId>

export const DashboardTemplateId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isTrimmed(),
	Schema.isPattern(/^[a-z][a-z0-9-]*$/u),
).pipe(
	Schema.brand("@maple/DashboardTemplateId"),
	Schema.annotate({ identifier: "@maple/DashboardTemplateId", title: "Dashboard Template ID" }),
)
export type DashboardTemplateId = Schema.Schema.Type<typeof DashboardTemplateId>

export const DashboardTemplateParameterKey = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isPattern(/^[a-z][a-z0-9_]*$/u),
).pipe(
	Schema.brand("@maple/DashboardTemplateParameterKey"),
	Schema.annotate({
		identifier: "@maple/DashboardTemplateParameterKey",
		title: "Dashboard Template Parameter Key",
	}),
)
export type DashboardTemplateParameterKey = Schema.Schema.Type<typeof DashboardTemplateParameterKey>

export const DashboardTemplateCategory = Schema.Literals([
	"application",
	"database",
	"infrastructure",
	"messaging",
]).annotate({
	identifier: "@maple/DashboardTemplateCategory",
	title: "Dashboard Template Category",
})
export type DashboardTemplateCategory = Schema.Schema.Type<typeof DashboardTemplateCategory>

export const ApiKeyId = MapleUuidId("@maple/ApiKeyId", "API Key ID")
export type ApiKeyId = Schema.Schema.Type<typeof ApiKeyId>

export const PostgresTransactionId = Schema.String.check(Schema.isTrimmed(), Schema.isPattern(/^\d+$/u)).pipe(
	Schema.brand("@maple/PostgresTransactionId"),
	Schema.annotate({
		identifier: "@maple/PostgresTransactionId",
		title: "Postgres Transaction ID",
		description:
			"Optional ElectricSQL reconciliation metadata encoded as an unsigned decimal string. Public API consumers that do not use ElectricSQL can ignore it.",
	}),
)
export type PostgresTransactionId = Schema.Schema.Type<typeof PostgresTransactionId>

export const ScrapeTargetId = MapleUuidId("@maple/ScrapeTargetId", "Scrape Target ID")
export type ScrapeTargetId = Schema.Schema.Type<typeof ScrapeTargetId>

export const GcpConnectorId = MapleUuidId("@maple/GcpConnectorId", "GCP Connector ID")
export type GcpConnectorId = Schema.Schema.Type<typeof GcpConnectorId>

export const SupabaseConnectionId = MapleUuidId("@maple/SupabaseConnectionId", "Supabase Connection ID")
export type SupabaseConnectionId = Schema.Schema.Type<typeof SupabaseConnectionId>

export const SupabaseProjectId = MapleUuidId("@maple/SupabaseProjectId", "Supabase Project ID")
export type SupabaseProjectId = Schema.Schema.Type<typeof SupabaseProjectId>

/** Supabase's own project identifier: 20 lowercase letters per the Management API spec. */
export const SupabaseProjectRef = Schema.String.check(Schema.isPattern(/^[a-z]{20}$/u)).pipe(
	Schema.brand("@maple/SupabaseProjectRef"),
	Schema.annotate({ identifier: "@maple/SupabaseProjectRef", title: "Supabase Project Ref" }),
)
export type SupabaseProjectRef = Schema.Schema.Type<typeof SupabaseProjectRef>

// Google's project id rules. The id is interpolated into a shell script, so nothing looser.
export const GcpProjectId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u)).pipe(
	Schema.brand("@maple/GcpProjectId"),
	Schema.annotate({ identifier: "@maple/GcpProjectId", title: "Google Cloud Project ID" }),
)
export type GcpProjectId = Schema.Schema.Type<typeof GcpProjectId>

/** The numeric id of a Google Cloud folder or organization. */
export const GcpResourceNumber = Schema.String.check(Schema.isPattern(/^[0-9]{1,20}$/u)).pipe(
	Schema.brand("@maple/GcpResourceNumber"),
	Schema.annotate({ identifier: "@maple/GcpResourceNumber", title: "Google Cloud Resource Number" }),
)
export type GcpResourceNumber = Schema.Schema.Type<typeof GcpResourceNumber>

/** A Google Cloud location as Security Command Center names it: `global`, or a region like `us-central1`. */
export const GcpLocation = Schema.String.check(Schema.isPattern(/^(global|[a-z]+-[a-z]+[0-9]{1,2})$/u)).pipe(
	Schema.brand("@maple/GcpLocation"),
	Schema.annotate({ identifier: "@maple/GcpLocation", title: "Google Cloud Location" }),
)
export type GcpLocation = Schema.Schema.Type<typeof GcpLocation>

export const SearchConsoleSiteId = MapleUuidId("@maple/SearchConsoleSiteId", "Search Console Site ID")
export type SearchConsoleSiteId = Schema.Schema.Type<typeof SearchConsoleSiteId>

/** A Search Console property: `sc-domain:example.com` or a URL prefix like `https://example.com/`. */
export const SearchConsoleSiteUrl = Schema.String.check(
	Schema.isMaxLength(2048),
	Schema.isPattern(/^(sc-domain:[a-z0-9.-]+|https?:\/\/[^\s]+)$/iu),
).pipe(
	Schema.brand("@maple/SearchConsoleSiteUrl"),
	Schema.annotate({ identifier: "@maple/SearchConsoleSiteUrl", title: "Search Console Site URL" }),
)
export type SearchConsoleSiteUrl = Schema.Schema.Type<typeof SearchConsoleSiteUrl>

export const AwsConnectionId = MapleUuidId("@maple/AwsConnectionId", "AWS Connection ID")
export type AwsConnectionId = Schema.Schema.Type<typeof AwsConnectionId>

export const CostSourceId = MapleUuidId("@maple/CostSourceId", "Cost Source ID")
export type CostSourceId = Schema.Schema.Type<typeof CostSourceId>

export const CostServiceLinkId = MapleUuidId("@maple/CostServiceLinkId", "Cost Service Link ID")
export type CostServiceLinkId = Schema.Schema.Type<typeof CostServiceLinkId>

export const SavedViewId = MapleUuidId("@maple/SavedViewId", "Saved View ID")
export type SavedViewId = Schema.Schema.Type<typeof SavedViewId>

// Twelve digits, as AWS prints it. It is interpolated into role ARNs and setup scripts.
export const AwsAccountId = Schema.String.check(Schema.isPattern(/^[0-9]{12}$/u)).pipe(
	Schema.brand("@maple/AwsAccountId"),
	Schema.annotate({ identifier: "@maple/AwsAccountId", title: "AWS Account ID" }),
)
export type AwsAccountId = Schema.Schema.Type<typeof AwsAccountId>

/**
 * What an AWS connection lets Maple read. Each module is its own managed policy on the role, so
 * turning one on is a stack update, not a reconnect.
 */
export const AWS_MODULES = ["observability", "inventory", "security", "cost", "audit"] as const
export const AwsModule = Schema.Literals(AWS_MODULES)
export type AwsModule = Schema.Schema.Type<typeof AwsModule>

/** A commercial or GovCloud AWS region code, like `us-east-1` or `us-gov-west-1`. */
export const AwsRegion = Schema.String.check(Schema.isPattern(/^[a-z]{2}(-gov)?-[a-z]+-[0-9]$/u)).pipe(
	Schema.brand("@maple/AwsRegion"),
	Schema.annotate({ identifier: "@maple/AwsRegion", title: "AWS Region" }),
)
export type AwsRegion = Schema.Schema.Type<typeof AwsRegion>

/** CloudWatch namespaces a connection's metric stream may send. */
export const AWS_METRIC_NAMESPACES = [
	"AWS/ECS",
	"ECS/ContainerInsights",
	"AWS/ApplicationELB",
	"AWS/NetworkELB",
	"AWS/RDS",
	"AWS/Lambda",
	"AWS/SQS",
	"AWS/EC2",
	"AWS/DynamoDB",
	"AWS/ApiGateway",
] as const
export const AwsMetricNamespace = Schema.Literals(AWS_METRIC_NAMESPACES)
export type AwsMetricNamespace = Schema.Schema.Type<typeof AwsMetricNamespace>

/** What a Google Cloud connector covers: one project, or everything under a folder or organization. */
export const GcpScopeType = Schema.Literals(["project", "folder", "organization"])
export type GcpScopeType = Schema.Schema.Type<typeof GcpScopeType>

/**
 * A runtime whose application output a log sink forwards or leaves out: what its code writes to
 * stdout and stderr. `cloud_run` covers services, jobs, worker pools and 2nd gen functions,
 * `cloud_functions` the 1st gen ones. In display order.
 */
export const GcpLogRuntime = Schema.Literals(["cloud_run", "cloud_functions", "app_engine", "gke"])
export type GcpLogRuntime = Schema.Schema.Type<typeof GcpLogRuntime>

export const AlertDestinationId = MapleUuidId("@maple/AlertDestinationId", "Alert Destination ID")
export type AlertDestinationId = Schema.Schema.Type<typeof AlertDestinationId>

export const AlertRuleId = MapleUuidId("@maple/AlertRuleId", "Alert Rule ID")
export type AlertRuleId = Schema.Schema.Type<typeof AlertRuleId>

export const AlertIncidentId = MapleUuidId("@maple/AlertIncidentId", "Alert Incident ID")
export type AlertIncidentId = Schema.Schema.Type<typeof AlertIncidentId>

export const AlertDeliveryEventId = MapleUuidId("@maple/AlertDeliveryEventId", "Alert Delivery Event ID")
export type AlertDeliveryEventId = Schema.Schema.Type<typeof AlertDeliveryEventId>

export const AlertSilenceId = MapleUuidId("@maple/AlertSilenceId", "Alert Silence ID")
export type AlertSilenceId = Schema.Schema.Type<typeof AlertSilenceId>

export const AlertMaintenanceWindowId = MapleUuidId(
	"@maple/AlertMaintenanceWindowId",
	"Alert Maintenance Window ID",
)
export type AlertMaintenanceWindowId = Schema.Schema.Type<typeof AlertMaintenanceWindowId>

export const AlertIncidentEventId = MapleUuidId("@maple/AlertIncidentEventId", "Alert Incident Event ID")
export type AlertIncidentEventId = Schema.Schema.Type<typeof AlertIncidentEventId>
export const EscalationChainId = MapleUuidId("@maple/EscalationChainId", "Escalation Chain ID")
export type EscalationChainId = Schema.Schema.Type<typeof EscalationChainId>
export const AlertEscalationRunId = MapleUuidId("@maple/AlertEscalationRunId", "Alert Escalation Run ID")
export type AlertEscalationRunId = Schema.Schema.Type<typeof AlertEscalationRunId>
export const OnCallScheduleId = MapleUuidId("@maple/OnCallScheduleId", "On-Call Schedule ID")
export type OnCallScheduleId = Schema.Schema.Type<typeof OnCallScheduleId>
export const OnCallOverrideId = MapleUuidId("@maple/OnCallOverrideId", "On-Call Override ID")
export type OnCallOverrideId = Schema.Schema.Type<typeof OnCallOverrideId>

export const MobileDeviceId = MapleUuidId("@maple/MobileDeviceId", "Mobile Device ID")
export type MobileDeviceId = Schema.Schema.Type<typeof MobileDeviceId>

/** One MCP OAuth grant: the refresh-token family a connected client rotates through. */
export const McpConnectionId = MapleUuidId("@maple/McpConnectionId", "MCP Connection ID")
export type McpConnectionId = Schema.Schema.Type<typeof McpConnectionId>

/** A device-bound (DPoP) credential: one registered public key for one installation and org. */
export const DeviceCredentialId = MapleUuidId("@maple/DeviceCredentialId", "Device Credential ID")
export type DeviceCredentialId = Schema.Schema.Type<typeof DeviceCredentialId>

export const AgentFeedbackId = MapleUuidId("@maple/AgentFeedbackId", "Agent Feedback ID")
export type AgentFeedbackId = Schema.Schema.Type<typeof AgentFeedbackId>

export const ChatWorkspaceId = MapleUuidId("@maple/ChatWorkspaceId", "Chat Workspace ID")
export type ChatWorkspaceId = Schema.Schema.Type<typeof ChatWorkspaceId>

export const ChatIdentityId = MapleUuidId("@maple/ChatIdentityId", "Chat Identity ID")
export type ChatIdentityId = Schema.Schema.Type<typeof ChatIdentityId>

export const ErrorIssueId = MapleUuidId("@maple/ErrorIssueId", "Error Issue ID")
export type ErrorIssueId = Schema.Schema.Type<typeof ErrorIssueId>

export const IssueEscalationId = MapleUuidId("@maple/IssueEscalationId", "Issue Escalation ID")
export type IssueEscalationId = Schema.Schema.Type<typeof IssueEscalationId>

export const ErrorIncidentId = MapleUuidId("@maple/ErrorIncidentId", "Error Incident ID")
export type ErrorIncidentId = Schema.Schema.Type<typeof ErrorIncidentId>

export const ActorId = MapleUuidId("@maple/ActorId", "Actor ID")
export type ActorId = Schema.Schema.Type<typeof ActorId>

export const ErrorIssueEventId = MapleUuidId("@maple/ErrorIssueEventId", "Error Issue Event ID")
export type ErrorIssueEventId = Schema.Schema.Type<typeof ErrorIssueEventId>

export const AuditLogEntryId = MapleUuidId("@maple/AuditLogEntryId", "Audit Log Entry ID")
export type AuditLogEntryId = Schema.Schema.Type<typeof AuditLogEntryId>

export const ErrorIssuePullRequestId = MapleUuidId(
	"@maple/ErrorIssuePullRequestId",
	"Error Issue Pull Request ID",
)
export type ErrorIssuePullRequestId = Schema.Schema.Type<typeof ErrorIssuePullRequestId>

export const ErrorIssueVerificationId = MapleUuidId(
	"@maple/ErrorIssueVerificationId",
	"Error Issue Verification ID",
)
export type ErrorIssueVerificationId = Schema.Schema.Type<typeof ErrorIssueVerificationId>

export const AnomalyIncidentId = MapleUuidId("@maple/AnomalyIncidentId", "Anomaly Incident ID")
export type AnomalyIncidentId = Schema.Schema.Type<typeof AnomalyIncidentId>

export const InvestigationId = MapleUuidId("@maple/InvestigationId", "Investigation ID")
export type InvestigationId = Schema.Schema.Type<typeof InvestigationId>

export const AuthMode = Schema.Literals(["clerk", "self_hosted"]).annotate({
	identifier: "@maple/AuthMode",
	title: "Auth Mode",
})
export type AuthMode = Schema.Schema.Type<typeof AuthMode>

export const IsoDateTimeString = Schema.String.check(
	Schema.makeFilter((value: string) => Number.isFinite(Date.parse(value)), {
		description: "Expected an ISO date-time string",
	}),
).pipe(
	Schema.brand("@maple/IsoDateTimeString"),
	Schema.annotate({
		identifier: "@maple/IsoDateTimeString",
		title: "ISO Date-Time String",
	}),
)
export type IsoDateTimeString = Schema.Schema.Type<typeof IsoDateTimeString>

export const ScrapeIntervalSeconds = Schema.Number.check(
	Schema.isInt(),
	Schema.isGreaterThanOrEqualTo(5),
	Schema.isLessThanOrEqualTo(300),
).pipe(
	Schema.brand("@maple/ScrapeIntervalSeconds"),
	Schema.annotate({
		identifier: "@maple/ScrapeIntervalSeconds",
		title: "Scrape Interval Seconds",
	}),
)
export type ScrapeIntervalSeconds = Schema.Schema.Type<typeof ScrapeIntervalSeconds>

export const ScrapeAuthType = Schema.Literals([
	"none",
	"bearer",
	"basic",
	"token",
	"planetscale_oauth",
	"supabase_oauth",
]).annotate({
	identifier: "@maple/ScrapeAuthType",
	title: "Scrape Auth Type",
})
export type ScrapeAuthType = Schema.Schema.Type<typeof ScrapeAuthType>

export const ScrapeTargetType = Schema.Literals(["prometheus", "planetscale", "supabase"]).annotate({
	identifier: "@maple/ScrapeTargetType",
	title: "Scrape Target Type",
})
export type ScrapeTargetType = Schema.Schema.Type<typeof ScrapeTargetType>

export const UptimeMonitorId = MapleUuidId("@maple/UptimeMonitorId", "Uptime Monitor ID")
export type UptimeMonitorId = Schema.Schema.Type<typeof UptimeMonitorId>

export const UptimeMonitorKind = Schema.Literals(["http", "tcp", "dns", "multistep", "heartbeat"]).annotate({
	identifier: "@maple/UptimeMonitorKind",
	title: "Uptime Monitor Kind",
})
export type UptimeMonitorKind = Schema.Schema.Type<typeof UptimeMonitorKind>

/** `pending` until the first result, `paused` while disabled. */
export const UptimeMonitorStatus = Schema.Literals(["pending", "up", "down", "paused"]).annotate({
	identifier: "@maple/UptimeMonitorStatus",
	title: "Uptime Monitor Status",
})
export type UptimeMonitorStatus = Schema.Schema.Type<typeof UptimeMonitorStatus>

/** Probe cadence for http/tcp/dns monitors: 30s to 1h. */
export const UptimeIntervalSeconds = Schema.Number.check(
	Schema.isInt(),
	Schema.isGreaterThanOrEqualTo(30),
	Schema.isLessThanOrEqualTo(3600),
).pipe(
	Schema.brand("@maple/UptimeIntervalSeconds"),
	Schema.annotate({ identifier: "@maple/UptimeIntervalSeconds", title: "Uptime Interval Seconds" }),
)
export type UptimeIntervalSeconds = Schema.Schema.Type<typeof UptimeIntervalSeconds>

export const SloId = MapleUuidId("@maple/SloId", "SLO ID")
export type SloId = Schema.Schema.Type<typeof SloId>

/** The rolling window an SLO's error budget is measured over. */
export const SloWindowDays = Schema.Literals([7, 28, 30]).annotate({
	identifier: "@maple/SloWindowDays",
	title: "SLO Window Days",
})
export type SloWindowDays = Schema.Schema.Type<typeof SloWindowDays>

/**
 * Latency SLI thresholds: the ladder the service rollups count spans under, so any
 * threshold on it reads the rollups instead of raw spans.
 */
export const SLO_LATENCY_THRESHOLDS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10000] as const
export const SloLatencyThresholdMs = Schema.Literals(SLO_LATENCY_THRESHOLDS_MS).annotate({
	identifier: "@maple/SloLatencyThresholdMs",
	title: "SLO Latency Threshold (ms)",
})
export type SloLatencyThresholdMs = Schema.Schema.Type<typeof SloLatencyThresholdMs>

export const StatusPageId = MapleUuidId("@maple/StatusPageId", "Status Page ID")
export type StatusPageId = Schema.Schema.Type<typeof StatusPageId>

export const StatusPageComponentId = MapleUuidId("@maple/StatusPageComponentId", "Status Page Component ID")
export type StatusPageComponentId = Schema.Schema.Type<typeof StatusPageComponentId>

export const StatusPageIncidentId = MapleUuidId("@maple/StatusPageIncidentId", "Status Page Incident ID")
export type StatusPageIncidentId = Schema.Schema.Type<typeof StatusPageIncidentId>

export const StatusPageIncidentUpdateId = MapleUuidId(
	"@maple/StatusPageIncidentUpdateId",
	"Status Page Incident Update ID",
)
export type StatusPageIncidentUpdateId = Schema.Schema.Type<typeof StatusPageIncidentUpdateId>

/** What a visitor sees per component, worst last. */
export const StatusPageComponentStatus = Schema.Literals([
	"operational",
	"maintenance",
	"degraded",
	"partial_outage",
	"major_outage",
]).annotate({ identifier: "@maple/StatusPageComponentStatus", title: "Status Page Component Status" })
export type StatusPageComponentStatus = Schema.Schema.Type<typeof StatusPageComponentStatus>

export const StatusPageIncidentKind = Schema.Literals(["incident", "maintenance"]).annotate({
	identifier: "@maple/StatusPageIncidentKind",
	title: "Status Page Incident Kind",
})
export type StatusPageIncidentKind = Schema.Schema.Type<typeof StatusPageIncidentKind>

/** Incidents move investigating → identified → monitoring → resolved; maintenance scheduled → in_progress → completed. */
export const StatusPageIncidentStatus = Schema.Literals([
	"investigating",
	"identified",
	"monitoring",
	"resolved",
	"scheduled",
	"in_progress",
	"completed",
]).annotate({ identifier: "@maple/StatusPageIncidentStatus", title: "Status Page Incident Status" })
export type StatusPageIncidentStatus = Schema.Schema.Type<typeof StatusPageIncidentStatus>

export const StatusPageIncidentImpact = Schema.Literals(["none", "minor", "major", "critical"]).annotate({
	identifier: "@maple/StatusPageIncidentImpact",
	title: "Status Page Incident Impact",
})
export type StatusPageIncidentImpact = Schema.Schema.Type<typeof StatusPageIncidentImpact>

/** Whether a linked monitor going down opens a page incident: never, as an unpublished draft, or live. */
export const StatusPageAutoIncidents = Schema.Literals(["off", "draft", "publish"]).annotate({
	identifier: "@maple/StatusPageAutoIncidents",
	title: "Status Page Auto Incidents",
})
export type StatusPageAutoIncidents = Schema.Schema.Type<typeof StatusPageAutoIncidents>

/**
 * Who can read a status page: anyone, visitors who know its password, or only signed-in members
 * of its org inside Maple (never served at the edge).
 */
export const StatusPageVisibility = Schema.Literals(["public", "password", "internal"]).annotate({
	identifier: "@maple/StatusPageVisibility",
	title: "Status Page Visibility",
})
export type StatusPageVisibility = Schema.Schema.Type<typeof StatusPageVisibility>

/**
 * Where a page's custom domain stands: waiting for the customer's DNS (CNAME and ownership),
 * waiting for its certificate, serving the page, or stopped with an error to fix.
 */
export const StatusPageCustomDomainStatus = Schema.Literals([
	"pending_dns",
	"pending_ssl",
	"active",
	"failed",
]).annotate({
	identifier: "@maple/StatusPageCustomDomainStatus",
	title: "Status Page Custom Domain Status",
})
export type StatusPageCustomDomainStatus = Schema.Schema.Type<typeof StatusPageCustomDomainStatus>

export const StatusPageUpdateSource = Schema.Literals([
	"dashboard",
	"api",
	"mcp",
	"auto",
	"break_glass",
]).annotate({
	identifier: "@maple/StatusPageUpdateSource",
	title: "Status Page Update Source",
})
export type StatusPageUpdateSource = Schema.Schema.Type<typeof StatusPageUpdateSource>

export const IngestAttributeMappingId = MapleUuidId(
	"@maple/IngestAttributeMappingId",
	"Ingest Attribute Mapping ID",
)
export type IngestAttributeMappingId = Schema.Schema.Type<typeof IngestAttributeMappingId>

export const SourceMapFileId = MapleUuidId("@maple/SourceMapFileId", "Source Map File ID")
export type SourceMapFileId = Schema.Schema.Type<typeof SourceMapFileId>

export const IngestMappingSourceContext = Schema.Literals(["span", "resource"]).annotate({
	identifier: "@maple/IngestMappingSourceContext",
	title: "Ingest Mapping Source Context",
})
export type IngestMappingSourceContext = Schema.Schema.Type<typeof IngestMappingSourceContext>

export const IngestMappingOperation = Schema.Literals(["move", "copy"]).annotate({
	identifier: "@maple/IngestMappingOperation",
	title: "Ingest Mapping Operation",
})
export type IngestMappingOperation = Schema.Schema.Type<typeof IngestMappingOperation>

export const IngestRuleId = MapleUuidId("@maple/IngestRuleId", "Ingest Rule ID")
export type IngestRuleId = Schema.Schema.Type<typeof IngestRuleId>

export const SourceId = MapleUuidId("@maple/SourceId", "Source ID")
export type SourceId = Schema.Schema.Type<typeof SourceId>

/** A connected system Maple queries in place (a database or an API); not an ingest `Source`. */
export const ExternalDataSourceId = MapleUuidId("@maple/ExternalDataSourceId", "External Data Source ID")
export type ExternalDataSourceId = Schema.Schema.Type<typeof ExternalDataSourceId>

/** Platforms that send telemetry to Maple with their own source token. */
export const PUSH_SOURCE_PLATFORMS = [
	"opentelemetry",
	"nodejs",
	"python",
	"go",
	"java",
	"dotnet",
	"ruby",
	"php",
	"rust",
	"browser",
	"kubernetes",
	"docker",
	"host",
	"cloudflare_ai_gateway",
	"claude_code",
] as const

/** Platforms Maple pulls from; their config lives in the integration's own table. */
export const PULL_SOURCE_PLATFORMS = [
	"prometheus",
	"cloudflare",
	"gcp",
	"railway",
	"vercel",
	"planetscale",
	"github",
	"aws",
	"supabase",
] as const

export const PushSourcePlatform = Schema.Literals(PUSH_SOURCE_PLATFORMS).annotate({
	identifier: "@maple/PushSourcePlatform",
	title: "Push Source Platform",
})
export type PushSourcePlatform = Schema.Schema.Type<typeof PushSourcePlatform>

export const PullSourcePlatform = Schema.Literals(PULL_SOURCE_PLATFORMS).annotate({
	identifier: "@maple/PullSourcePlatform",
	title: "Pull Source Platform",
})
export type PullSourcePlatform = Schema.Schema.Type<typeof PullSourcePlatform>

export const SourcePlatform = Schema.Literals([...PUSH_SOURCE_PLATFORMS, ...PULL_SOURCE_PLATFORMS]).annotate({
	identifier: "@maple/SourcePlatform",
	title: "Source Platform",
})
export type SourcePlatform = Schema.Schema.Type<typeof SourcePlatform>

export const isPushSourcePlatform = Schema.is(PushSourcePlatform)

/** A source token: the gateway resolves anything with this prefix by its hash. */
export const SOURCE_TOKEN_PREFIX = "maple_src_"

/** A public source token: still a source token, but made to ship in client code (browsers). */
export const PUBLIC_SOURCE_TOKEN_PREFIX = `${SOURCE_TOKEN_PREFIX}pk_`

/** Platforms whose code ships to end users, so their source token is a public one. */
export const isPublicSourcePlatform = (platform: SourcePlatform): boolean => platform === "browser"

/** The token's prefix for a source on this platform. */
export const sourceTokenPrefix = (platform: SourcePlatform): string =>
	isPublicSourcePlatform(platform) ? PUBLIC_SOURCE_TOKEN_PREFIX : SOURCE_TOKEN_PREFIX

/**
 * `default` stands for the org's public/private ingest keys, `token` carries its own
 * `maple_src_` token, `integration` is owned by an integration row (its `source_id`).
 */
export const SourceKind = Schema.Literals(["default", "token", "integration"]).annotate({
	identifier: "@maple/SourceKind",
	title: "Source Kind",
})
export type SourceKind = Schema.Schema.Type<typeof SourceKind>

/** Signal families a source can be limited to; `sessions` covers replays and session events. */
export const SourceSignal = Schema.Literals([
	"traces",
	"logs",
	"metrics",
	"sessions",
	"events",
	"profiles",
]).annotate({
	identifier: "@maple/SourceSignal",
	title: "Source Signal",
})
export type SourceSignal = Schema.Schema.Type<typeof SourceSignal>

/** `set` always overwrites the resource attribute; `default` only fills it when the sender left it out. */
export const SourceAttributeMode = Schema.Literals(["set", "default"]).annotate({
	identifier: "@maple/SourceAttributeMode",
	title: "Source Attribute Mode",
})
export type SourceAttributeMode = Schema.Schema.Type<typeof SourceAttributeMode>

export const SourceResourceAttribute = Schema.Struct({
	key: Schema.String,
	value: Schema.String,
	mode: SourceAttributeMode,
}).annotate({
	identifier: "@maple/SourceResourceAttribute",
	title: "Source Resource Attribute",
})
export type SourceResourceAttribute = Schema.Schema.Type<typeof SourceResourceAttribute>

export const RecommendationIssueId = MapleUuidId("@maple/RecommendationIssueId", "Recommendation Issue ID")
export type RecommendationIssueId = Schema.Schema.Type<typeof RecommendationIssueId>

export const ServiceName = MapleTelemetry("@maple/ServiceName", "Service Name")
export type ServiceName = Schema.Schema.Type<typeof ServiceName>

export const DeploymentEnvironment = MapleTelemetry("@maple/DeploymentEnvironment", "Deployment Environment")
export type DeploymentEnvironment = Schema.Schema.Type<typeof DeploymentEnvironment>

export const ServiceNamespace = MapleTelemetry("@maple/ServiceNamespace", "Service Namespace")
export type ServiceNamespace = Schema.Schema.Type<typeof ServiceNamespace>

export const SpanName = MapleTelemetry("@maple/SpanName", "Span Name")
export type SpanName = Schema.Schema.Type<typeof SpanName>

export const CommitSha = MapleTelemetry("@maple/CommitSha", "Commit SHA")
export type CommitSha = Schema.Schema.Type<typeof CommitSha>

export const FingerprintHash = MapleTelemetry("@maple/FingerprintHash", "Fingerprint Hash")
export type FingerprintHash = Schema.Schema.Type<typeof FingerprintHash>

export const MetricName = MapleTelemetry("@maple/MetricName", "Metric Name")
export type MetricName = Schema.Schema.Type<typeof MetricName>

// Title Case per the repo's span status convention; verified distinct values in the
// warehouse are exactly Ok / Error / Unset.
export const StatusCode = Schema.Literals(["Ok", "Error", "Unset"]).annotate({
	identifier: "@maple/StatusCode",
	title: "Span Status Code",
})
export type StatusCode = Schema.Schema.Type<typeof StatusCode>

export const SpanKind = Schema.Literals(["Internal", "Server", "Client", "Producer", "Consumer"]).annotate({
	identifier: "@maple/SpanKind",
	title: "Span Kind",
})
export type SpanKind = Schema.Schema.Type<typeof SpanKind>

export const HttpMethod = Schema.Literals([
	"GET",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"HEAD",
	"OPTIONS",
	"TRACE",
	"CONNECT",
]).annotate({
	identifier: "@maple/HttpMethod",
	title: "HTTP Method",
})
export type HttpMethod = Schema.Schema.Type<typeof HttpMethod>

export const ExternalUserId = MapleId("@maple/ExternalUserId", "External User ID")
export type ExternalUserId = Schema.Schema.Type<typeof ExternalUserId>

/**
 * Which chat connector a conversation reached Maple through.
 *
 * Opaque: Maple's core runs one agent, and everything that differs between one chat platform and
 * the next belongs to that platform's connector rather than to a literal here. Lowercase
 * alphanumeric, bounded, and no `-`, because it is one dash-separated segment of a chat session's
 * tab id.
 */
export const ChatConnectorId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(32),
	Schema.isPattern(/^[a-z][a-z0-9]*$/u),
).pipe(
	Schema.brand("@maple/ChatConnectorId"),
	Schema.annotate({ identifier: "@maple/ChatConnectorId", title: "Chat Connector ID" }),
)
export type ChatConnectorId = Schema.Schema.Type<typeof ChatConnectorId>

/**
 * What a connector calls one conversation — a thread, a channel, or both joined however it likes.
 *
 * Only the connector knows what makes a conversation unique on its platform, so the value is its
 * own. The charset is what a session tab id can carry unambiguously: no `-`, since that is what
 * the tab splits on, and bounded because the session id names a Durable Object.
 */
export const ChatConversationKey = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(128),
	Schema.isPattern(/^[A-Za-z0-9_.:]+$/u),
).pipe(
	Schema.brand("@maple/ChatConversationKey"),
	Schema.annotate({ identifier: "@maple/ChatConversationKey", title: "Chat Conversation Key" }),
)
export type ChatConversationKey = Schema.Schema.Type<typeof ChatConversationKey>

/** The longest PromQL query a widget, the share path or the PromQL routes take. */
export const MAX_PROMQL_QUERY_LENGTH = 10_000

/** The longest `legendFormat` a PromQL widget takes. */
export const MAX_PROMQL_LEGEND_LENGTH = 500
