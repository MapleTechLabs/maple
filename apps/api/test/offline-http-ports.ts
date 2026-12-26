/** Offline graph fixtures. Every external operation fails rather than reaching a real service. */
import { StatusPageStore } from "@maple/backend-alerting/status-pages/StatusPageStore"
import { Effect, Layer, Option } from "effect"
import { fakeChatSessionsLayer } from "@maple/backend-testing/chat-sessions-fake"
import { envPorts } from "@maple/backend-platform/env-ports"
import {
	AlertingClusterWake,
	ApiClusterWake,
	OrgEraserClusterWake,
	PollersClusterWake,
} from "@maple/backend-platform/cluster-wake"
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
	MapleDbConnection,
	McpOAuthRateLimit,
	MigrationUploadBucket,
	PlanetScaleWebhookQueueProducer,
	ReplayBlobBucket,
	SchemaApplyWorkflow,
	SelfHostedLoginRateLimit,
	ShareLinkRateLimit,
	sourceMapBucketLayer,
	RepoScanQueueProducer,
	VcsBackfillQueueProducer,
	VcsCiQueueProducer,
	VcsSyncQueueProducer,
} from "@maple/backend-platform/bindings"
const rejectIO = () => Effect.die("Unexpected external I/O in cold-path probe")
const queue = { sendBatch: rejectIO }
const limiter = { limit: rejectIO }
/** The offline ports over exactly `env`. */
export const offlinePortsOver = (env: Record<string, unknown>) =>
	Layer.mergeAll(
		Layer.succeed(VcsSyncQueueProducer, queue),
		Layer.succeed(VcsBackfillQueueProducer, queue),
		Layer.succeed(VcsCiQueueProducer, queue),
		Layer.succeed(RepoScanQueueProducer, queue),
		Layer.succeed(PlanetScaleWebhookQueueProducer, queue),
		Layer.succeed(AuditEventsQueueProducer, queue),
		Layer.succeed(CancellationReviewQueueProducer, queue),
		Layer.succeed(ApiV2RateLimit, limiter),
		Layer.succeed(ShareLinkRateLimit, limiter),
		Layer.succeed(CliAuthRateLimit, limiter),
		Layer.succeed(SelfHostedLoginRateLimit, limiter),
		Layer.succeed(McpOAuthRateLimit, limiter),
		Layer.succeed(AwsEventsRateLimit, limiter),
		Layer.succeed(DataSourceProductionCallLimit, limiter),
		Layer.succeed(DataSourceDevelopmentCallLimit, limiter),
		Layer.succeed(DataSourceSqlQueryLimit, limiter),
		Layer.succeed(ReplayBlobBucket, { getBytes: rejectIO }),
		sourceMapBucketLayer({ getBytes: rejectIO, put: rejectIO, delete: rejectIO, list: rejectIO }),
		Layer.succeed(MigrationUploadBucket, {
			getBytes: rejectIO,
			put: rejectIO,
			delete: rejectIO,
			list: rejectIO,
		}),
		StatusPageStore.inMemory,
		Layer.succeed(MapleDbConnection, Option.none()),
		Layer.succeed(EmailSender, Option.none()),
		Layer.succeed(SchemaApplyWorkflow, { create: rejectIO }),
		Layer.succeed(PollersClusterWake, { trigger: rejectIO }),
		Layer.succeed(AlertingClusterWake, { trigger: rejectIO }),
		Layer.succeed(OrgEraserClusterWake, { trigger: rejectIO }),
		Layer.succeed(ApiClusterWake, { trigger: rejectIO }),
		// Every session call fails: the probe must not reach a Durable Object.
		fakeChatSessionsLayer(() => ({})),
		envPorts(env),
	)

/** The offline ports over `env` laid on top of the offline defaults (a Clerk-mode env, say). */
export const offlinePortsWith = (env: Record<string, unknown>) =>
	offlinePortsOver({
		TINYBIRD_HOST: "https://warehouse.invalid",
		TINYBIRD_TOKEN: "offline",
		MAPLE_ROOT_PASSWORD: "offline-benchmark-only",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
		...env,
	})

export const offlinePorts = offlinePortsWith({})
