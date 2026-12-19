/**
 * Typed Effect Cluster wake contracts and service ports across Maple's four Cluster-hosting
 * Workers (`pollers`, `alerting`, `org-eraser`, `api`).
 *
 * Backend services read these ports via `Effect.serviceOption(...)` so unit tests and local/CLI
 * runs without a Cluster remain zero-dependency, while deployed Workers wire them either directly
 * into their local `AlchemyCloudflareCluster` or across private Cloudflare Service Bindings.
 */
import {
	ALERTING_CLUSTER_BINDING,
	ALERTING_CLUSTER_SECRET,
	dispatchClusterTrigger,
	ORG_ERASER_CLUSTER_BINDING,
	ORG_ERASER_CLUSTER_SECRET,
	POLLERS_CLUSTER_BINDING,
	POLLERS_CLUSTER_SECRET,
} from "@maple/infra/cloudflare"
import { Context, Effect, Layer, Schema } from "effect"

// ── Pollers cluster triggers ─────────────────────────────────────────────────────────────────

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

export const PollersClusterTrigger = Schema.Union([
	Schema.TaggedStruct("SearchConsoleSite", {
		orgId: Schema.String,
		siteId: Schema.String,
		prime: Schema.optional(Schema.Boolean),
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("CostSource", {
		orgId: Schema.String,
		sourceId: Schema.String,
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("IntegrationPoller", {
		kind: IntegrationPollerKind,
		targetId: Schema.String,
		orgId: Schema.optional(Schema.String),
		immediate: Schema.optional(Schema.Boolean),
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("PostMergeReview", {
		orgId: Schema.String,
		reviewId: Schema.String,
		commentAttempt: Schema.Int,
		dueAt: Schema.Int,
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
			}),
	})

// ── Alerting cluster triggers ────────────────────────────────────────────────────────────────

export const AlertingClusterTrigger = Schema.Union([
	Schema.TaggedStruct("FixVerification", {
		orgId: Schema.String,
		verificationId: Schema.String,
		attempt: Schema.Int,
		verifyAfter: Schema.Int,
	}),
	Schema.TaggedStruct("CustomDomain", {
		orgId: Schema.String,
		pageId: Schema.String,
		hostname: Schema.String,
		immediate: Schema.optional(Schema.Boolean),
		revalidate: Schema.optional(Schema.Boolean),
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("AlertFlowRun", {
		orgId: Schema.String,
		runId: Schema.String,
		wakeAt: Schema.optional(Schema.Int),
		immediate: Schema.optional(Schema.Boolean),
	}),
	Schema.TaggedStruct("AlertDeliveryDestination", {
		orgId: Schema.String,
		destinationId: Schema.String,
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("AlertMemberNotifications", {
		orgId: Schema.String,
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("IssueEscalation", {
		orgId: Schema.String,
		escalationId: Schema.String,
		dueAt: Schema.optional(Schema.Int),
	}),
	Schema.TaggedStruct("SmartAlertsNotify", {
		orgId: Schema.String,
		dueAt: Schema.optional(Schema.Int),
	}),
])
export type AlertingClusterTrigger = typeof AlertingClusterTrigger.Type

export interface AlertingClusterWakeApi {
	readonly trigger: (payload: AlertingClusterTrigger) => Effect.Effect<void>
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
	orgId: Schema.String,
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
			}),
	})

// ── API-local cluster wake port (PR review debounce + VCS backfills) ─────────────────────────

export const ApiClusterTrigger = Schema.Union([
	Schema.TaggedStruct("PrReviewPushDebounce", {
		orgId: Schema.String,
		repositoryId: Schema.String,
		prNumber: Schema.Int,
		headSha: Schema.String,
		dueAt: Schema.Int,
		jobJson: Schema.String,
	}),
	Schema.TaggedStruct("PrReviewPushCancel", {
		orgId: Schema.String,
		repositoryId: Schema.String,
		prNumber: Schema.Int,
	}),
	Schema.TaggedStruct("VcsBackfill", {
		orgId: Schema.String,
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
