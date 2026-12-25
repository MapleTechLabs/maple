/**
 * Typed Effect Cluster wake contracts and service ports across Maple's four Cluster-hosting
 * Workers (`pollers`, `alerting`, `org-eraser`, `api`).
 *
 * Backend services read these ports via `Effect.serviceOption(...)` so unit tests and local/CLI
 * runs without a Cluster remain zero-dependency, while deployed Workers wire them either directly
 * into their local `AlchemyCloudflareCluster` or across private Cloudflare Service Bindings.
 */
import { PrReviewId } from "@maple/domain/http/pr-review"
import { GitCommitSha, VcsProviderId, VcsRepositoryId } from "@maple/domain/vcs"
import {
	ALERTING_CLUSTER_BINDING,
	ALERTING_CLUSTER_SECRET,
	dispatchClusterTrigger,
	ORG_ERASER_CLUSTER_BINDING,
	ORG_ERASER_CLUSTER_SECRET,
	POLLERS_CLUSTER_BINDING,
	POLLERS_CLUSTER_SECRET,
} from "@maple/infra/cloudflare"
import {
	AlertDestinationId,
	AlertFlowRunId,
	AlertRuleId,
	AwsConnectionId,
	CostSourceId,
	ErrorIssueVerificationId,
	GcpConnectorId,
	MigrationId,
	IssueEscalationId,
	OrgId,
	SearchConsoleSiteId,
	StatusPageId,
} from "@maple/primitives"
import { Context, Effect, Layer, Schema } from "effect"

// ── Pollers cluster triggers ─────────────────────────────────────────────────────────────────

export const OrgPollerKind = Schema.Literals([
	"supabase_logs",
	"supabase_insights",
	"supabase_discovery",
	"cloudflare_analytics",
	"planetscale",
	"railway_metrics",
	"vercel",
])
export const GcpPollerKind = Schema.Literals(["gcp_metrics", "gcp_security"])
export const AwsPollerKind = Schema.Literals(["aws_security", "aws_connections"])
export const FleetPollerKind = Schema.Literals(["fleet", "fleet_findings"])

export const IntegrationPollerKind = Schema.Literals([
	"supabase_logs",
	"supabase_insights",
	"supabase_discovery",
	"cloudflare_analytics",
	"gcp_metrics",
	"planetscale",
	"railway_metrics",
	"vercel",
	"aws_security",
	"gcp_security",
	"fleet",
	"fleet_findings",
	"aws_connections",
])
export type IntegrationPollerKind = typeof IntegrationPollerKind.Type

export const IntegrationPollerTarget = Schema.Union([
	Schema.Struct({ kind: OrgPollerKind, orgId: OrgId }),
	Schema.Struct({ kind: GcpPollerKind, orgId: OrgId, connectorId: GcpConnectorId }),
	Schema.Struct({ kind: AwsPollerKind, orgId: OrgId, connectionId: AwsConnectionId }),
	Schema.Struct({ kind: FleetPollerKind, orgId: OrgId, connectionId: Schema.String }),
])
export type IntegrationPollerTarget = typeof IntegrationPollerTarget.Type

export const integrationPollerTargetId = (target: IntegrationPollerTarget): string => {
	switch (target.kind) {
		case "gcp_metrics":
		case "gcp_security":
			return target.connectorId
		case "aws_security":
		case "aws_connections":
		case "fleet":
		case "fleet_findings":
			return target.connectionId
		default:
			return target.orgId
	}
}

export const PollersClusterTrigger = Schema.Union([
	Schema.TaggedStruct("SearchConsoleSite", {
		orgId: OrgId,
		siteId: SearchConsoleSiteId,
		prime: Schema.optional(Schema.Boolean),
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("CostSource", {
		orgId: OrgId,
		sourceId: CostSourceId,
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("IntegrationPoller", {
		target: IntegrationPollerTarget,
		immediate: Schema.optional(Schema.Boolean),
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("PostMergeReview", {
		orgId: OrgId,
		reviewId: PrReviewId,
		commentAttempt: Schema.Int,
		dueAt: Schema.Int,
	}),
	/** One migration: finds its live services and imports its history. */
	Schema.TaggedStruct("MigrationImport", {
		orgId: OrgId,
		migrationId: MigrationId,
		dueAt: Schema.optional(Schema.Int),
	}),
])
export type PollersClusterTrigger = typeof PollersClusterTrigger.Type

export interface PollersClusterWakeApi {
	readonly trigger: (payload: PollersClusterTrigger) => Effect.Effect<void>
}

export class PollersClusterWake extends Context.Service<PollersClusterWake, PollersClusterWakeApi>()(
	"@maple/backend/platform/PollersClusterWake",
) {}

export const layerPollersClusterWakeFromEnv = (env: Record<string, unknown>) =>
	Layer.succeed(PollersClusterWake, {
		trigger: (payload) =>
			dispatchClusterTrigger({
				env,
				bindingName: POLLERS_CLUSTER_BINDING,
				secretName: POLLERS_CLUSTER_SECRET,
				host: "maple-pollers.internal",
				schema: PollersClusterTrigger,
				payload,
			}).pipe(Effect.asVoid),
	})

// ── Alerting cluster triggers ────────────────────────────────────────────────────────────────

export const AlertingClusterTrigger = Schema.Union([
	Schema.TaggedStruct("FixVerification", {
		orgId: OrgId,
		verificationId: ErrorIssueVerificationId,
		attempt: Schema.Int,
		verifyAfter: Schema.Int,
	}),
	Schema.TaggedStruct("CustomDomain", {
		orgId: OrgId,
		pageId: StatusPageId,
		hostname: Schema.String,
		immediate: Schema.optional(Schema.Boolean),
		revalidate: Schema.optional(Schema.Boolean),
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("AlertFlowRun", {
		orgId: OrgId,
		runId: AlertFlowRunId,
		wakeAt: Schema.optional(Schema.Int),
		immediate: Schema.optional(Schema.Boolean),
	}),
	Schema.TaggedStruct("AlertDeliveryDestination", {
		orgId: OrgId,
		destinationId: AlertDestinationId,
		dueAt: Schema.optional(Schema.Int),
		/** Deliver only this rule's rows, at once. */
		ruleId: Schema.optional(AlertRuleId),
	}),
	Schema.TaggedStruct("AlertMemberNotifications", {
		orgId: OrgId,
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("IssueEscalation", {
		orgId: OrgId,
		escalationId: IssueEscalationId,
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("SmartAlertsNotify", {
		orgId: OrgId,
		dueAt: Schema.optional(Schema.Int),
	}),
])
export type AlertingClusterTrigger = typeof AlertingClusterTrigger.Type

export interface AlertingClusterWakeApi {
	readonly trigger: (payload: AlertingClusterTrigger) => Effect.Effect<boolean>
}

export class AlertingClusterWake extends Context.Service<AlertingClusterWake, AlertingClusterWakeApi>()(
	"@maple/backend/platform/AlertingClusterWake",
) {}

export const layerAlertingClusterWakeFromEnv = (env: Record<string, unknown>) =>
	Layer.succeed(AlertingClusterWake, {
		trigger: (payload) =>
			dispatchClusterTrigger({
				env,
				bindingName: ALERTING_CLUSTER_BINDING,
				secretName: ALERTING_CLUSTER_SECRET,
				host: "maple-alerting.internal",
				schema: AlertingClusterTrigger,
				payload,
			}),
	})

// ── Org-eraser cluster triggers ──────────────────────────────────────────────────────────────

export const OrgEraserClusterTrigger = Schema.TaggedStruct("OrgErasure", {
	orgId: OrgId,
})
export type OrgEraserClusterTrigger = typeof OrgEraserClusterTrigger.Type

export interface OrgEraserClusterWakeApi {
	readonly trigger: (payload: OrgEraserClusterTrigger) => Effect.Effect<void>
}

export class OrgEraserClusterWake extends Context.Service<OrgEraserClusterWake, OrgEraserClusterWakeApi>()(
	"@maple/backend/platform/OrgEraserClusterWake",
) {}

export const layerOrgEraserClusterWakeFromEnv = (env: Record<string, unknown>) =>
	Layer.succeed(OrgEraserClusterWake, {
		trigger: (payload) =>
			dispatchClusterTrigger({
				env,
				bindingName: ORG_ERASER_CLUSTER_BINDING,
				secretName: ORG_ERASER_CLUSTER_SECRET,
				host: "maple-org-eraser.internal",
				schema: OrgEraserClusterTrigger,
				payload,
			}).pipe(Effect.asVoid),
	})

// ── API-local cluster wake port (PR review debounce + VCS backfills) ─────────────────────────

export const ApiClusterTrigger = Schema.Union([
	Schema.TaggedStruct("PrReviewPushDebounce", {
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		prNumber: Schema.Int,
		headSha: GitCommitSha,
		dueAt: Schema.Int,
		jobJson: Schema.String,
	}),
	Schema.TaggedStruct("VcsBackfill", {
		provider: VcsProviderId,
		orgId: Schema.optional(OrgId),
		externalInstallationId: Schema.String,
		externalRepoId: Schema.String,
		branch: Schema.optional(Schema.String),
		dueAt: Schema.optional(Schema.Int),
		jobJson: Schema.String,
	}),
])
export type ApiClusterTrigger = typeof ApiClusterTrigger.Type

export interface ApiClusterWakeApi {
	/** Returns `true` when the cluster RPC was durably enqueued, `false` when callers should fall back. */
	readonly trigger: (payload: ApiClusterTrigger) => Effect.Effect<boolean>
}

export class ApiClusterWake extends Context.Service<ApiClusterWake, ApiClusterWakeApi>()(
	"@maple/backend/platform/ApiClusterWake",
) {}
