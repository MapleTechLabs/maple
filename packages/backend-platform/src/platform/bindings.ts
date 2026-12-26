/**
 * The Cloudflare bindings the api's services reach, as Maple-owned ports.
 *
 * A service depends on one of these tags, never on the Worker env: the api
 * Worker provides them from alchemy's typed binding clients (`worker/bindings.ts`),
 * tests provide fakes, and a host without the binding (the alerting Worker,
 * the CLI) provides nothing — services that can degrade read the tag through
 * `Effect.serviceOption`. Every method keeps its failure in the typed channel.
 */
import type { SecurityAuditWorkflowPayload } from "@maple/domain/security-audit"
import type { ChatSessionClient } from "@maple/domain/chat-session-stub"
import { Array as Arr, Clock, Context, Effect, Layer, Option, Order, Schema, String as Str } from "effect"

export class QueueSendError extends Schema.TaggedError<QueueSendError>()(
	"@maple/backend/platform/QueueSendError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

/**
 * The producer side of one Cloudflare Queue.
 *
 * BOUNDARY: bodies are opaque here on purpose — each producer service encodes
 * its job with that job's schema before it reaches this port, and the queue
 * carries JSON it never inspects.
 */
export interface QueueProducer {
	readonly sendBatch: (
		messages: ReadonlyArray<{ readonly body: unknown; readonly delaySeconds?: number }>,
	) => Effect.Effect<void, QueueSendError>
}

/** Vendor-agnostic VCS webhook deltas: pushes, pull request events and comments. */
export class VcsSyncQueueProducer extends Context.Service<VcsSyncQueueProducer, QueueProducer>()(
	"@maple/backend/platform/VcsSyncQueueProducer",
) {}

/** Bulk VCS refreshes (branch and commit backfills, dependency scans), kept off the webhook queue. */
export class VcsBackfillQueueProducer extends Context.Service<VcsBackfillQueueProducer, QueueProducer>()(
	"@maple/backend/platform/VcsBackfillQueueProducer",
) {}

/** Finished CI runs and jobs, whose log copies are slow, kept off the webhook queue. */
export class VcsCiQueueProducer extends Context.Service<VcsCiQueueProducer, QueueProducer>()(
	"@maple/backend/platform/VcsCiQueueProducer",
) {}

/** Repository secret and misconfiguration scans: minutes each, so one per consumer invocation. */
export class RepoScanQueueProducer extends Context.Service<RepoScanQueueProducer, QueueProducer>()(
	"@maple/backend/platform/RepoScanQueueProducer",
) {}

/** PlanetScale webhook deliveries, decoupled from the receiving request. */
export class PlanetScaleWebhookQueueProducer extends Context.Service<
	PlanetScaleWebhookQueueProducer,
	QueueProducer
>()("@maple/backend/platform/PlanetScaleWebhookQueueProducer") {}

/** Cancelled plans waiting for their review, run off the Autumn webhook's request. */
export class CancellationReviewQueueProducer extends Context.Service<
	CancellationReviewQueueProducer,
	QueueProducer
>()("@maple/api/platform/CancellationReviewQueueProducer") {}

/** Org audit-log entries on their way to the warehouse. */
export class AuditEventsQueueProducer extends Context.Service<AuditEventsQueueProducer, QueueProducer>()(
	"@maple/backend/platform/AuditEventsQueueProducer",
) {}

export class RateLimitBindingError extends Schema.TaggedError<RateLimitBindingError>()(
	"@maple/backend/platform/RateLimitBindingError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

/** One Cloudflare rate-limit binding. Callers scope keys under `MAPLE_ENVIRONMENT` so counters never cross deployments. */
export interface RateLimiter {
	readonly limit: (key: string) => Effect.Effect<{ readonly success: boolean }, RateLimitBindingError>
}

export class ApiV2RateLimit extends Context.Service<ApiV2RateLimit, RateLimiter>()(
	"@maple/backend/platform/ApiV2RateLimit",
) {}
/** Every viewer of one share link together; the per-viewer bucket stays on `ApiV2RateLimit`. */
export class ShareLinkRateLimit extends Context.Service<ShareLinkRateLimit, RateLimiter>()(
	"@maple/backend/platform/ShareLinkRateLimit",
) {}
export class CliAuthRateLimit extends Context.Service<CliAuthRateLimit, RateLimiter>()(
	"@maple/backend/platform/CliAuthRateLimit",
) {}
/** Self-hosted root-password logins, keyed by client IP. */
export class SelfHostedLoginRateLimit extends Context.Service<SelfHostedLoginRateLimit, RateLimiter>()(
	"@maple/backend/platform/SelfHostedLoginRateLimit",
) {}
export class McpOAuthRateLimit extends Context.Service<McpOAuthRateLimit, RateLimiter>()(
	"@maple/backend/platform/McpOAuthRateLimit",
) {}
export class McpToolsRateLimit extends Context.Service<McpToolsRateLimit, RateLimiter>()(
	"@maple/backend/platform/McpToolsRateLimit",
) {}
/** One AWS connection's finding event deliveries, keyed by connection id. */
export class AwsEventsRateLimit extends Context.Service<AwsEventsRateLimit, RateLimiter>()(
	"@maple/backend/platform/AwsEventsRateLimit",
) {}
/** Maple's share of a production Clerk instance's API limit, keyed by data source id. */
export class DataSourceProductionCallLimit extends Context.Service<
	DataSourceProductionCallLimit,
	RateLimiter
>()("@maple/backend/platform/DataSourceProductionCallLimit") {}
/** The same for development instances, whose own limit is a tenth of production's. */
export class DataSourceDevelopmentCallLimit extends Context.Service<
	DataSourceDevelopmentCallLimit,
	RateLimiter
>()("@maple/backend/platform/DataSourceDevelopmentCallLimit") {}
/** Queries Maple sends one SQL data source (an org's own ClickHouse), keyed by data source id. */
export class DataSourceSqlQueryLimit extends Context.Service<DataSourceSqlQueryLimit, RateLimiter>()(
	"@maple/backend/platform/DataSourceSqlQueryLimit",
) {}

export class ObjectStoreError extends Schema.TaggedError<ObjectStoreError>()(
	"@maple/backend/platform/ObjectStoreError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
		/** The store refused for a passing reason, so the same call may succeed a moment later. */
		transient: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
	},
) {}

/** The read side of one bucket. */
export interface ObjectStore {
	/** The object's bytes, or `None` when there is no object under `key`. */
	readonly getBytes: (key: string) => Effect.Effect<Option.Option<Uint8Array>, ObjectStoreError>
}

/** Session-replay rrweb payloads, written by the ingest gateway. */
export class ReplayBlobBucket extends Context.Service<ReplayBlobBucket, ObjectStore>()(
	"@maple/backend/platform/ReplayBlobBucket",
) {}

/** Deletes a bucket's objects under a key prefix, one listing page at a time. */
export interface ObjectPrefixEraser {
	/** Deletes one page of objects under `prefix` and says how many went; `0` means none are left. */
	readonly deletePage: (prefix: string) => Effect.Effect<number, ObjectStoreError>
}

/** The replay bucket's delete side, for erasing a deleted organization's recordings. */
export class ReplayBlobEraser extends Context.Service<ReplayBlobEraser, ObjectPrefixEraser>()(
	"@maple/backend/platform/ReplayBlobEraser",
) {}

/** One listed object: its key and when it was written (epoch ms). */
export interface StoredObject {
	readonly key: string
	readonly uploadedAt: number
}

/** A bucket the host may also write to, list and delete from. */
export interface WritableObjectStore extends ObjectStore {
	readonly put: (
		key: string,
		bytes: Uint8Array,
		contentType: string,
	) => Effect.Effect<void, ObjectStoreError>
	/** Deleting a key that holds no object is not an error. */
	readonly delete: (keys: ReadonlyArray<string>) => Effect.Effect<void, ObjectStoreError>
	/** One page of objects under `prefix` in key order, after `startAfter` when given. */
	readonly list: (options: {
		readonly prefix: string
		readonly startAfter?: string | undefined
		readonly limit: number
	}) => Effect.Effect<
		{ readonly objects: ReadonlyArray<StoredObject>; readonly truncated: boolean },
		ObjectStoreError
	>
}

/** A {@link WritableObjectStore} over `objects`, which the caller may inspect. */
export const inMemoryObjectStore = (objects: Map<string, Uint8Array>): WritableObjectStore => {
	const uploadedAt = new Map<string, number>()
	return {
		getBytes: (key) => Effect.sync(() => Option.fromNullishOr(objects.get(key))),
		put: (key, bytes) =>
			Effect.map(Clock.currentTimeMillis, (now) => {
				objects.set(key, bytes)
				uploadedAt.set(key, now)
			}),
		delete: (keys) =>
			Effect.sync(() => {
				Arr.forEach(keys, (key) => objects.delete(key))
			}),
		list: ({ prefix, startAfter, limit }) =>
			Effect.sync(() => {
				const keys = Arr.filter(
					Arr.sort(Array.from(objects.keys()), Order.String),
					(key) => Str.startsWith(prefix)(key) && (startAfter === undefined || key > startAfter),
				)
				return {
					objects: Arr.map(Arr.take(keys, limit), (key) => ({
						key,
						uploadedAt: uploadedAt.get(key) ?? 0,
					})),
					truncated: keys.length > limit,
				}
			}),
	}
}

/** Read side of the source map bucket: symbolication on hosts that never upload (the alerting tick). */
export class SourceMapReadBucket extends Context.Service<SourceMapReadBucket, ObjectStore>()(
	"@maple/backend/platform/SourceMapReadBucket",
) {}

/** Uploaded JavaScript source maps, read and written by the api. */
export class SourceMapBucket extends Context.Service<SourceMapBucket, WritableObjectStore>()(
	"@maple/backend/platform/SourceMapBucket",
) {}

/** Both sides of the source map bucket over one store, for the api and tests. */
export const sourceMapBucketLayer = (store: WritableObjectStore) =>
	Layer.mergeAll(Layer.succeed(SourceMapBucket, store), Layer.succeed(SourceMapReadBucket, store))

/** The source map bucket's delete side, for erasing a deleted organization's uploads. */
export class SourceMapEraser extends Context.Service<SourceMapEraser, ObjectPrefixEraser>()(
	"@maple/backend/platform/SourceMapEraser",
) {}

/** Files of an organization's migration: the api writes them, the pollers Worker imports and deletes them. */
export class MigrationUploadBucket extends Context.Service<MigrationUploadBucket, WritableObjectStore>()(
	"@maple/backend/platform/MigrationUploadBucket",
) {}

/** The migration upload bucket's delete side, for erasing a deleted organization's files. */
export class MigrationUploadEraser extends Context.Service<MigrationUploadEraser, ObjectPrefixEraser>()(
	"@maple/backend/platform/MigrationUploadEraser",
) {}

/** What the Postgres layers dial: the Hyperdrive connection string and the identity attributes its spans carry. */
export interface DatabaseConnection {
	readonly connectionString: string
	/** Never contains credentials. */
	readonly attributes: Record<string, unknown>
}

/** The `MAPLE_DB` Hyperdrive, or `None` on a stage without an application database (PR previews). */
export class MapleDbConnection extends Context.Service<
	MapleDbConnection,
	Option.Option<DatabaseConnection>
>()("@maple/backend/platform/MapleDbConnection") {}

export class WorkflowStartError extends Schema.TaggedError<WorkflowStartError>()(
	"@maple/backend/platform/WorkflowStartError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

/** Starts instances of one Cloudflare Workflow. */
export interface WorkflowStarter<Params> {
	readonly create: (params: Params) => Effect.Effect<void, WorkflowStartError>
}

/** The per-org ClickHouse schema apply, hosted by the api Worker. */
export class SchemaApplyWorkflow extends Context.Service<
	SchemaApplyWorkflow,
	WorkflowStarter<{ readonly orgId: string; readonly runId: string }>
>()("@maple/backend/platform/SchemaApplyWorkflow") {}

export class WorkflowCancelError extends Schema.TaggedError<WorkflowCancelError>()(
	"@maple/backend/platform/WorkflowCancelError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

export interface SecurityAuditWorkflowControl extends WorkflowStarter<SecurityAuditWorkflowPayload> {
	/** Terminates the run's instance; one that is already gone or finished is not an error. */
	readonly cancel: (runId: string) => Effect.Effect<void, WorkflowCancelError>
	/** Whether the run's instance is over or gone, so nothing will settle its row; false when unknown. */
	readonly hasEnded: (runId: string) => Effect.Effect<boolean>
}

/** One security-audit run, hosted by the ai Worker because the agents run there. Keyed by run id. */
export class SecurityAuditWorkflowStarter extends Context.Service<
	SecurityAuditWorkflowStarter,
	SecurityAuditWorkflowControl
>()("@maple/backend/platform/SecurityAuditWorkflowStarter") {}

export class EmailSendError extends Schema.TaggedError<EmailSendError>()(
	"@maple/backend/platform/EmailSendError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

export interface EmailMessage {
	readonly from: string
	readonly to: string
	readonly subject: string
	readonly html: string
	readonly replyTo?: string | undefined
	readonly headers?: Readonly<Record<string, string>> | undefined
}

export interface EmailSenderClient {
	readonly send: (message: EmailMessage) => Effect.Effect<{ readonly messageId: string }, EmailSendError>
}

/** The `send_email` binding, or `None` on a stage that does not bind it (everything but prd). */
export class EmailSender extends Context.Service<EmailSender, Option.Option<EmailSenderClient>>()(
	"@maple/backend/platform/EmailSender",
) {
	/** A host without the binding: email is off. */
	static readonly none = Layer.succeed(this, Option.none())
}

/** maple-ai, which serves `/mcp`, the chat surface and incident triage. `None` where the Worker does not bind it. */
export class AiWorkerFetcher extends Context.Service<AiWorkerFetcher, Option.Option<Fetcher>>()(
	"@maple/backend/platform/AiWorkerFetcher",
) {
	static readonly none = Layer.succeed(this, Option.none())
}

/** maple-security-audit, which serves `/api/security-audit/*` writes/settings and hosts `SecurityAuditWorkflow`. `None` where unbound. */
export class SecurityAuditWorkerFetcher extends Context.Service<
	SecurityAuditWorkerFetcher,
	Option.Option<Fetcher>
>()("@maple/backend/platform/SecurityAuditWorkerFetcher") {
	static readonly none = Layer.succeed(this, Option.none())
}

/** The repository sandbox Worker. `None` on a deployment that did not provision one. */
export class SandboxFetcher extends Context.Service<SandboxFetcher, Option.Option<Fetcher>>()(
	"@maple/backend/platform/SandboxFetcher",
) {
	static readonly none = Layer.succeed(this, Option.none())
}

/** The Worker Loader that runs the agents' `run_code` programs in Dynamic Workers. `None` where unbound. */
export class CodeLoader extends Context.Service<CodeLoader, Option.Option<WorkerLoader>>()(
	"@maple/backend/platform/CodeLoader",
) {}

/** Addresses `ChatSession` Durable Objects, bound through alchemy (`chat-sessions.ts`). A host without the binding provides nothing. */
export interface ChatSessionsApi {
	readonly session: (sessionId: string) => ChatSessionClient
}

export class ChatSessions extends Context.Service<ChatSessions, ChatSessionsApi>()(
	"@maple/backend/platform/ChatSessions",
) {}
