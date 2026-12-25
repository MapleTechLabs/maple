/**
 * The api Worker's bindings, on alchemy's capabilities: the init yields one
 * typed client per resource it reaches at runtime (`bindApiClients`), which
 * attaches the native binding at plan time and reads it off the env in the
 * isolate, and the clients become the Maple-owned ports the service graph
 * depends on (`apiPorts`).
 *
 */
import { StatusPageStore } from "@maple/backend-alerting/status-pages/StatusPageStore"
import { StatusSnapshotsBucket, StatusSnapshotsKv } from "@maple/infra/cloudflare"
import {
	AuditIntakeQueue,
	MapleDb,
	MigrationUploadsBucket,
	ReplayBlobs,
	SourceMapsBucket,
} from "@maple/infra/cloudflare"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { dischargeRuntimeContext } from "@maple/infra/worker-runtime"
import { Effect, Layer } from "effect"
import {
	ApiV2RateLimit,
	AuditEventsQueueProducer,
	AwsEventsRateLimit,
	CancellationReviewQueueProducer,
	CliAuthRateLimit,
	DataSourceDevelopmentCallLimit,
	DataSourceProductionCallLimit,
	DataSourceSqlQueryLimit,
	EmailSender,
	McpOAuthRateLimit,
	MigrationUploadBucket,
	PlanetScaleWebhookQueueProducer,
	ReplayBlobBucket,
	SchemaApplyWorkflow,
	SelfHostedLoginRateLimit,
	ShareLinkRateLimit,
	RepoScanQueueProducer,
	VcsBackfillQueueProducer,
	VcsCiQueueProducer,
	VcsSyncQueueProducer,
	WorkflowStartError,
	type WorkflowStarter,
	sourceMapBucketLayer,
} from "@maple/backend-platform/bindings"
import {
	rateLimiterAdapter,
	readOnlyObjectStoreAdapter,
	writableObjectStoreAdapter,
} from "@maple/backend-platform/cloudflare-adapters"
import { bindDataSourceRateLimits } from "@maple/backend-integrations/data-sources/cloudflare-rate-limits"
import { bindChatSessions, layerChatSessions } from "@maple/backend-platform/chat-sessions"
import {
	ApiClusterWake,
	type ApiClusterWakeApi,
	layerAlertingClusterWakeFromEnv,
	layerOrgEraserClusterWakeFromEnv,
	layerPollersClusterWakeFromEnv,
} from "@maple/backend-platform/cluster-wake"
import { bindEmailSender } from "@maple/backend-platform/email-sender"
import { envPorts } from "@maple/backend-platform/env-ports"
import { queueProducer } from "@maple/backend-platform/queue-producer"
import { layerMapleDbConnection } from "@maple/backend-platform/pg-connection-source"
import {
	API_V2_RATE_LIMIT_PERIOD_SECONDS,
	API_V2_RATE_LIMIT_REQUESTS,
} from "@maple/backend-core/auth/ApiV2RateLimiter"
import {
	AWS_EVENTS_RATE_LIMIT_PERIOD_SECONDS,
	AWS_EVENTS_RATE_LIMIT_REQUESTS,
} from "@maple/backend-security/cloud-security/AwsEventsRateLimiter"
import {
	SHARE_LINK_RATE_LIMIT_PERIOD_SECONDS,
	SHARE_LINK_RATE_LIMIT_REQUESTS,
} from "@maple/backend-core/auth/ShareRateLimiter"
import {
	SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS,
	SELF_HOSTED_LOGIN_RATE_LIMIT_PERIOD_SECONDS,
} from "@maple/backend-core/auth/SelfHostedLoginRateLimiter"
import {
	CancellationReviewsQueue,
	PlanetScaleWebhookQueue,
	RepoScanQueue,
	VcsBackfillQueue,
	VcsCiQueue,
	VcsSyncQueue,
} from "../resources/queues"

/**
 * The clients the init obtains. Each `yield*` binds its resource to the
 * Worker at plan time; in the isolate it resolves the binding from the env.
 */
export const bindApiClients = Effect.gen(function* () {
	// `MAPLE_DB`, in the stage's flavor; read back off the env by the port below.
	yield* MapleDb
	return {
		vcsSync: yield* Cloudflare.Queues.WriteQueue(VcsSyncQueue),
		vcsBackfill: yield* Cloudflare.Queues.WriteQueue(VcsBackfillQueue),
		vcsCi: yield* Cloudflare.Queues.WriteQueue(VcsCiQueue),
		repoScans: yield* Cloudflare.Queues.WriteQueue(RepoScanQueue),
		planetScaleWebhooks: yield* Cloudflare.Queues.WriteQueue(PlanetScaleWebhookQueue),
		auditEvents: yield* Cloudflare.Queues.WriteQueue(AuditIntakeQueue),
		cancellationReviews: yield* Cloudflare.Queues.WriteQueue(CancellationReviewsQueue),
		// Read side of the replay payload store.
		replayBlobs: yield* Cloudflare.R2.ReadBucket(ReplayBlobs),
		// Published status pages: the publish endpoint writes snapshots, page deletes clear them.
		statusKv: yield* Cloudflare.KV.ReadWriteNamespace(StatusSnapshotsKv),
		statusBucket: yield* Cloudflare.R2.ReadWriteBucket(StatusSnapshotsBucket),
		// Uploaded source maps: the v2 upload writes them, symbolication reads them.
		sourceMaps: yield* Cloudflare.R2.ReadWriteBucket(SourceMapsBucket),
		// Migration files: the v2 upload writes them, the pollers Worker imports them.
		migrationUploads: yield* Cloudflare.R2.ReadWriteBucket(MigrationUploadsBucket),
		apiV2RateLimit: yield* Cloudflare.RateLimit("API_V2_RATE_LIMITER", {
			namespaceId: 2026071801,
			simple: { limit: API_V2_RATE_LIMIT_REQUESTS, period: API_V2_RATE_LIMIT_PERIOD_SECONDS },
		}),
		shareLinkRateLimit: yield* Cloudflare.RateLimit("SHARE_LINK_RATE_LIMITER", {
			namespaceId: 2026110401,
			simple: { limit: SHARE_LINK_RATE_LIMIT_REQUESTS, period: SHARE_LINK_RATE_LIMIT_PERIOD_SECONDS },
		}),
		cliAuthRateLimit: yield* Cloudflare.RateLimit("CLI_AUTH_RATE_LIMITER", {
			namespaceId: 2026072101,
			simple: { limit: 30, period: 60 },
		}),
		selfHostedLoginRateLimit: yield* Cloudflare.RateLimit("SELF_HOSTED_LOGIN_RATE_LIMITER", {
			namespaceId: 2026111811,
			simple: {
				limit: SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS,
				period: SELF_HOSTED_LOGIN_RATE_LIMIT_PERIOD_SECONDS,
			},
		}),
		mcpOAuthRateLimit: yield* Cloudflare.RateLimit("MCP_OAUTH_RATE_LIMITER", {
			namespaceId: 2026072102,
			simple: { limit: 60, period: 60 },
		}),
		// One AWS connection's finding events, keyed by connection id.
		awsEventsRateLimit: yield* Cloudflare.RateLimit("AWS_EVENTS_RATE_LIMITER", {
			namespaceId: 2026111701,
			simple: { limit: AWS_EVENTS_RATE_LIMIT_REQUESTS, period: AWS_EVENTS_RATE_LIMIT_PERIOD_SECONDS },
		}),
		// Shared data-source rate limiters (identical namespaceIds across api and ai).
		...(yield* bindDataSourceRateLimits),
		// `send_email`, prd only.
		email: yield* bindEmailSender,
		// maple-ai's chat Durable Object, cross-script.
		chatSessions: yield* bindChatSessions,
	}
})

type ApiBindingClients = Effect.Success<typeof bindApiClients>

/** The binding layers `bindApiClients` needs on the init. */
export const ApiBindingsLive = Layer.mergeAll(
	Cloudflare.Hyperdrive.ConnectBinding,
	Cloudflare.Queues.WriteQueueBinding,
	Cloudflare.R2.ReadBucketBinding,
	Cloudflare.KV.ReadWriteNamespaceBinding,
	Cloudflare.R2.ReadWriteBucketBinding,
	Cloudflare.Workers.RateLimitBinding,
	Cloudflare.Email.SendBinding,
)

const limiter = rateLimiterAdapter
const objectStore = readOnlyObjectStoreAdapter
const writableObjectStore = writableObjectStoreAdapter

/**
 * Alchemy's `create` dies when the binding rejects; recovered here into the
 * port's typed channel, so the caller can release the run it claimed.
 */
const workflowStarter = <Params>(handle: Cloudflare.WorkflowHandle<Params>): WorkflowStarter<Params> => ({
	create: (params) =>
		handle.create({ params }).pipe(
			Effect.asVoid,
			Effect.catchDefect((cause) =>
				Effect.fail(
					new WorkflowStartError({
						message: cause instanceof Error ? cause.message : "workflow create failed",
						cause,
					}),
				),
			),
		),
})

/**
 * The ports the service graph depends on, over the clients the init bound,
 * plus the env-backed ports (`envPorts`: the env itself as `WorkerEnvironment`,
 * the `ConfigProvider`, the ai service binding) and the `ChatSessions` port: the one place
 * a graph in this Worker gets its env from. `env` carries the `MAPLE_DB`
 * binding — real in the isolate, empty at plan time, where nothing reads it.
 */
export const apiPorts = (
	clients: ApiBindingClients,
	schemaApply: Cloudflare.WorkflowHandle<{ readonly orgId: string }>,
	env: Record<string, unknown>,
	apiClusterWake?: ApiClusterWakeApi,
) =>
	Layer.mergeAll(
		Layer.succeed(VcsSyncQueueProducer, queueProducer(clients.vcsSync)),
		Layer.succeed(VcsBackfillQueueProducer, queueProducer(clients.vcsBackfill)),
		Layer.succeed(VcsCiQueueProducer, queueProducer(clients.vcsCi)),
		Layer.succeed(RepoScanQueueProducer, queueProducer(clients.repoScans)),
		Layer.succeed(PlanetScaleWebhookQueueProducer, queueProducer(clients.planetScaleWebhooks)),
		Layer.succeed(AuditEventsQueueProducer, queueProducer(clients.auditEvents)),
		Layer.succeed(CancellationReviewQueueProducer, queueProducer(clients.cancellationReviews)),
		Layer.succeed(ApiV2RateLimit, limiter(clients.apiV2RateLimit)),
		Layer.succeed(ShareLinkRateLimit, limiter(clients.shareLinkRateLimit)),
		Layer.succeed(CliAuthRateLimit, limiter(clients.cliAuthRateLimit)),
		Layer.succeed(SelfHostedLoginRateLimit, limiter(clients.selfHostedLoginRateLimit)),
		Layer.succeed(McpOAuthRateLimit, limiter(clients.mcpOAuthRateLimit)),
		Layer.succeed(AwsEventsRateLimit, limiter(clients.awsEventsRateLimit)),
		Layer.succeed(DataSourceProductionCallLimit, limiter(clients.dataSourceProductionCallLimit)),
		Layer.succeed(DataSourceDevelopmentCallLimit, limiter(clients.dataSourceDevelopmentCallLimit)),
		Layer.succeed(DataSourceSqlQueryLimit, limiter(clients.dataSourceSqlQueryLimit)),
		Layer.succeed(ReplayBlobBucket, objectStore(clients.replayBlobs)),
		sourceMapBucketLayer(writableObjectStore(clients.sourceMaps)),
		Layer.succeed(MigrationUploadBucket, writableObjectStore(clients.migrationUploads)),
		Layer.unwrap(
			dischargeRuntimeContext(Effect.all([clients.statusKv.raw, clients.statusBucket.raw])).pipe(
				Effect.map(([kv, bucket]) => StatusPageStore.fromBindings(kv, bucket)),
			),
		),
		Layer.succeed(EmailSender, clients.email),
		Layer.succeed(SchemaApplyWorkflow, workflowStarter(schemaApply)),
		layerMapleDbConnection(env),
		envPorts(env),
		layerChatSessions(clients.chatSessions, env),
		layerPollersClusterWakeFromEnv(env),
		layerAlertingClusterWakeFromEnv(env),
		layerOrgEraserClusterWakeFromEnv(env),
		apiClusterWake === undefined ? Layer.empty : Layer.succeed(ApiClusterWake, apiClusterWake),
	)

export type ApiPortsLayer = ReturnType<typeof apiPorts>
