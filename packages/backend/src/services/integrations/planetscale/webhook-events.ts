import { createHash, createHmac, randomUUID } from "node:crypto"
import {
	canonicalJson,
	CompiledProjectionRegistry,
	defineSignalFields,
	ProjectorRegistry,
	SignalSourceRegistry,
	type MapleCloudEvent,
	type SignalProjector,
	type SignalSourceAdapter,
} from "@maple/eventing-core"
import type { IssueSeverity, OrgId, PlanetScaleEventCategory, WorkflowState } from "@maple/domain/http"
import { ActorId, ErrorIssueEventId, ErrorIssueId } from "@maple/primitives"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	Actors,
	ErrorIssues,
	ErrorIssueEvents,
	PlanetscaleIssueReceipts,
	PlanetscaleDatabases,
	PlanetscaleEvents,
	type ErrorIssueRow,
} from "@maple/db/tables"
import { Clock, Effect, Option, Result, Schema, String as Str } from "effect"
import { timestampMs } from "@maple/backend/platform/time"
import { Database, DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { secretsEqual } from "@maple/backend/services/auth/secret-equal"
import { issueReopenFor, snoozeHolds } from "@maple/domain/error-issue-lifecycle"
import { applyIssueReopen } from "@maple/backend/services/errors/issue-reopen"

/**
 * PlanetScale webhook event handling: signature verification, payload decode,
 * event → action classification, and the issue-hub upsert for events that
 * warrant triage (OOM restarts, storage thresholds, anomalies). Mirrors
 * `services/errors/issue-hub.ts` (alert incidents → kind="alert" issues) but standalone,
 * with kind="integration" and the `planetscale:{database}:{event}` fingerprint
 * so repeated firings dedupe into one issue that re-opens.
 */

/** Verify PlanetScale's `X-PlanetScale-Signature`: HMAC-SHA256 hex of the raw body. */
export const verifyPlanetScaleSignature = (
	rawBody: string,
	secret: string,
	signatureHeader: string | undefined,
): boolean => {
	if (!signatureHeader) return false
	const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")
	return secretsEqual(Str.toLowerCase(Str.trim(signatureHeader)), expected)
}

export const PlanetScaleWebhookPayload = Schema.Struct({
	/** Unix epoch seconds. */
	timestamp: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	event: Schema.String,
	organization: Schema.optionalKey(Schema.NullOr(Schema.String)),
	database: Schema.optionalKey(Schema.NullOr(Schema.String)),
	resource: Schema.optionalKey(Schema.NullOr(Schema.JsonObject)),
})
export type PlanetScaleWebhookPayload = typeof PlanetScaleWebhookPayload.Type

export const decodePlanetScaleWebhookPayload = Schema.decodeUnknownEffect(
	Schema.fromJsonString(PlanetScaleWebhookPayload),
)

export interface PlanetScaleWebhookEventInput {
	readonly orgId: string
	readonly connectionId: string
	readonly payload: PlanetScaleWebhookPayload
	readonly receivedAt: number
}

interface PlanetScaleWebhookAdapterInput {
	readonly connectionId: string
	readonly payload: PlanetScaleWebhookPayload
}

interface PlanetScaleWebhookAdapterContext {
	readonly tenantId: string
	readonly acceptedAt: string
}

const EpochMillisSchema = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(0),
	Schema.isLessThanOrEqualTo(8_640_000_000_000_000),
)
const validDate = (epochMs: number): Date => new Date(Schema.decodeSync(EpochMillisSchema)(epochMs))

export const planetScaleWebhookTimestampMillis = (payload: PlanetScaleWebhookPayload): number | null => {
	if (payload.timestamp == null || !Number.isFinite(payload.timestamp) || payload.timestamp <= 0)
		return null
	const epochMs = Math.trunc(payload.timestamp * 1_000)
	return Number.isSafeInteger(epochMs) ? epochMs : null
}

/**
 * Maximum clock skew / delivery age accepted at HTTP ingress for a signed PlanetScale
 * webhook payload (±10 minutes).
 *
 * PlanetScale signs the raw JSON body (`X-PlanetScale-Signature`, HMAC-SHA256 hex) which
 * carries `timestamp` in Unix epoch seconds. PlanetScale expects a 2xx response within 2 s
 * and does not publish an exact retry schedule, only that it retries failed deliveries and
 * disables webhooks after repeated failures. Because Maple acknowledges within milliseconds
 * of enqueueing onto Cloudflare Queues, ±10 minutes absorbs clock skew and short retries
 * while keeping every accepted delivery well inside the 90-day `planetscale_issue_receipts`
 * and `planetscale_events` dedupe retention window — closing both post-retention replays
 * and the timestamp-less bypass where `occurredAtMs` fell back to `receivedAt`.
 */
export const PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 10 * 60
export const PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_MS =
	PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS * 1_000

export type PlanetScaleTimestampCheck =
	| { readonly _tag: "ok"; readonly timestampMs: number }
	| { readonly _tag: "missing" }
	| { readonly _tag: "stale"; readonly timestampMs: number; readonly driftMs: number }

export const checkPlanetScaleWebhookTimestamp = (
	payload: PlanetScaleWebhookPayload,
	nowMs: number,
	toleranceMs: number = PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_MS,
): PlanetScaleTimestampCheck => {
	const timestampMs = planetScaleWebhookTimestampMillis(payload)
	if (timestampMs === null) return { _tag: "missing" }
	const driftMs = Math.abs(nowMs - timestampMs)
	return driftMs > toleranceMs ? { _tag: "stale", timestampMs, driftMs } : { _tag: "ok", timestampMs }
}

export const PLANETSCALE_WEBHOOK_ADAPTER: SignalSourceAdapter<
	PlanetScaleWebhookAdapterInput,
	PlanetScaleWebhookAdapterContext
> = {
	definition: {
		sourceKind: "planetscale.webhook",
		fields: [
			{
				field: { namespace: "signal", key: "event.name", type: "string" },
				operators: ["exists", "eq", "neq", "contains", "in"],
				sensitivity: "public",
				replay: "unavailable",
			},
		],
	},
	normalize: ({ connectionId, payload }, context) => {
		const observedAtDate = validDate(timestampMs(context.acceptedAt))
		const payloadJson = Schema.decodeSync(PlanetScaleWebhookPayload)(payload)
		const occurredAtMs = planetScaleWebhookTimestampMillis(payload) ?? observedAtDate.getTime()
		const occurredAt = validDate(occurredAtMs).toISOString()
		const occurrenceId = `derived:sha256:${createHash("sha256")
			.update(connectionId)
			.update("\0")
			.update(canonicalJson(payloadJson))
			.update("\0")
			.update(occurredAt)
			.digest("hex")}`
		return [
			{
				sourceKind: "planetscale.webhook",
				source: `urn:maple:planetscale:${connectionId}`,
				tenantId: context.tenantId,
				occurrenceId,
				identityQuality: "derived",
				occurredAt,
				observedAt: observedAtDate.toISOString(),
				subject:
					payload.database == null
						? `planetscale-connections/${connectionId}`
						: `planetscale-databases/${payload.database}`,
				fields: defineSignalFields([
					{
						field: { namespace: "signal", key: "event.name", type: "string" },
						value: { type: "string", value: payload.event },
					},
				]),
				data: {
					connectionId,
					event: payload.event,
					organization: payload.organization ?? null,
					database: payload.database ?? null,
					resource: payloadJson.resource ?? null,
				},
			},
		]
	},
}

const PlanetScaleWebhookEventDataSchema = Schema.Struct({
	connectionId: Schema.String,
	event: Schema.String,
	organization: Schema.NullOr(Schema.String),
	database: Schema.NullOr(Schema.String),
	resource: Schema.NullOr(Schema.JsonObject),
})

const decodePlanetScaleWebhookEventData = Schema.decodeUnknownSync(PlanetScaleWebhookEventDataSchema)

const decodePlanetScaleWebhookProjectorOutput = decodePlanetScaleWebhookEventData

const PLANETSCALE_WEBHOOK_PROJECTOR: SignalProjector<Record<string, never>> = {
	id: "planetscale.webhook",
	version: 1,
	sourceKinds: ["planetscale.webhook"],
	outputType: "dev.maple.planetscale.webhook.received.v1",
	dataSchema: "urn:maple:event-schema:planetscale-webhook:v1",
	decodeOutput: decodePlanetScaleWebhookProjectorOutput,
	decodeConfig: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Never)),
	project: (signal) => ({ data: decodePlanetScaleWebhookEventData(signal.data) }),
}

const PLANETSCALE_SOURCES = Result.getOrThrow(
	new SignalSourceRegistry().register(PLANETSCALE_WEBHOOK_ADAPTER.definition),
)
const PLANETSCALE_PROJECTORS = Result.getOrThrow(
	new ProjectorRegistry().register(PLANETSCALE_WEBHOOK_PROJECTOR),
)

const PLANETSCALE_REGISTRIES = new Map<string, CompiledProjectionRegistry>()
const planetScaleRegistry = (
	orgId: string,
): Result.Result<CompiledProjectionRegistry, import("@maple/eventing-core").ProjectionInvalid> =>
	Result.gen(function* () {
		const existing = PLANETSCALE_REGISTRIES.get(orgId)
		if (existing !== undefined) return existing
		const registry = yield* CompiledProjectionRegistry.compile(
			[
				{
					id: "planetscale-webhook",
					revision: 1,
					enabled: true,
					tenantId: orgId,
					sourceKind: "planetscale.webhook",
					selector: {
						op: "exists",
						field: { namespace: "signal", key: "event.name", type: "string" },
					},
					projector: { id: "planetscale.webhook", version: 1, config: {} },
					activeFrom: "1970-01-01T00:00:00.000Z",
				},
			],
			PLANETSCALE_SOURCES,
			PLANETSCALE_PROJECTORS,
		)

		if (PLANETSCALE_REGISTRIES.size >= 128) {
			const oldest = PLANETSCALE_REGISTRIES.keys().next().value
			if (oldest !== undefined) PLANETSCALE_REGISTRIES.delete(oldest)
		}
		PLANETSCALE_REGISTRIES.set(orgId, registry)
		return registry
	})

/**
 * The unique-index conflict fired but the winning row is not visible. Fails the
 * transaction; `upsertPlanetScaleIssue` folds it into a `DatabaseError` so the
 * queue retries the delivery instead of acking a lost occurrence.
 */
export class PlanetScaleIssueConflictUnresolved extends Schema.TaggedError<PlanetScaleIssueConflictUnresolved>()(
	"@maple/backend/planetscale/PlanetScaleIssueConflictUnresolved",
	{ message: Schema.String, orgId: Schema.String, fingerprintHash: Schema.String },
) {}

export class PlanetScaleWebhookProjectionInvalid extends Schema.TaggedError<PlanetScaleWebhookProjectionInvalid>()(
	"@maple/backend/planetscale/PlanetScaleWebhookProjectionInvalid",
	{ message: Schema.String, orgId: Schema.String, connectionId: Schema.String, cause: Schema.Defect() },
) {}

const ProjectionInputSchema = Schema.Struct({
	orgId: Schema.NonEmptyString.check(Schema.isTrimmed()),
	connectionId: Schema.NonEmptyString.check(Schema.isTrimmed()),
	receivedAt: EpochMillisSchema,
	payload: PlanetScaleWebhookPayload,
})

/** Decode once at the host boundary; malformed input is a typed queue/HTTP outcome. */
export const projectPlanetScaleWebhookEvent = (
	input: PlanetScaleWebhookEventInput,
): Result.Result<MapleCloudEvent, PlanetScaleWebhookProjectionInvalid> => {
	const invalid = (cause: unknown) =>
		new PlanetScaleWebhookProjectionInvalid({
			message: "Invalid PlanetScale webhook projection",
			orgId: input.orgId,
			connectionId: input.connectionId,
			cause,
		})
	return Result.gen(function* () {
		const decoded = yield* Schema.decodeResult(ProjectionInputSchema)(input).pipe(
			Result.mapError(invalid),
		)
		const observedAt = new Date(decoded.receivedAt).toISOString()
		const signals = yield* Result.try({
			try: () =>
				PLANETSCALE_WEBHOOK_ADAPTER.normalize(
					{ connectionId: decoded.connectionId, payload: decoded.payload },
					{ tenantId: decoded.orgId, acceptedAt: observedAt },
				),
			catch: invalid,
		})
		const signal = signals[0]
		if (signal === undefined) return yield* Result.fail(invalid("PlanetScale adapter produced no signal"))
		const registry = yield* planetScaleRegistry(decoded.orgId).pipe(Result.mapError(invalid))
		const result = yield* registry.evaluate(signal, observedAt).pipe(Result.mapError(invalid))
		const failure = result.failures[0]
		if (failure !== undefined) return yield* Result.fail(invalid(failure))
		const event = result.events[0]
		if (event === undefined || result.events.length !== 1)
			return yield* Result.fail(invalid("PlanetScale projection produced no event"))
		return event
	})
}

export const planetScaleWebhookPayloadFromEvent = (
	event: Pick<MapleCloudEvent, "type" | "dataschema" | "time" | "tenantid" | "source"> & {
		readonly data: unknown
	},
	orgId: string,
	connectionId: string,
) =>
	Schema.decodeUnknownResult(
		Schema.Struct({
			type: Schema.Literal("dev.maple.planetscale.webhook.received.v1"),
			dataschema: Schema.Literal("urn:maple:event-schema:planetscale-webhook:v1"),
			tenantid: Schema.Literal(orgId),
			source: Schema.Literal(`urn:maple:planetscale:${connectionId}`),
			time: Schema.String.check(
				Schema.makeFilter(
					(value) => Number.isSafeInteger(timestampMs(value)) && timestampMs(value) > 0,
					{ expected: "a positive event timestamp" },
				),
			),
			data: Schema.Struct({
				...PlanetScaleWebhookEventDataSchema.fields,
				connectionId: Schema.Literal(connectionId),
			}),
		}),
	)(event).pipe(
		Result.map(({ time, data }): PlanetScaleWebhookPayload => ({
			timestamp: timestampMs(time) / 1000,
			event: data.event,
			organization: data.organization,
			database: data.database,
			resource: data.resource,
		})),
		Result.mapError(
			(cause) =>
				new PlanetScaleWebhookProjectionInvalid({
					message: "Invalid queued PlanetScale webhook event",
					orgId,
					connectionId,
					cause,
				}),
		),
	)

export interface PlanetScaleTimelineSpec {
	/** Where the event belongs on the timeline. Mirrored by the web vocabulary table. */
	readonly category: typeof PlanetScaleEventCategory.Type
	/** Normalized lifecycle state; null when the event isn't a state transition. */
	readonly state: string | null
	readonly title: (payload: PlanetScaleWebhookPayload) => string
}

/**
 * `issue` carries a `timeline` too: a branch running out of memory belongs in
 * the triage hub *and* on the chart next to the CPU spike it caused.
 */
export type PlanetScaleEventAction =
	| {
			readonly action: "issue"
			readonly severity: IssueSeverity
			readonly title: string
			readonly describe: (payload: PlanetScaleWebhookPayload) => string
			readonly timeline: PlanetScaleTimelineSpec
	  }
	| { readonly action: "timeline"; readonly timeline: PlanetScaleTimelineSpec }
	| { readonly action: "log" }
	| { readonly action: "test" }

export const planetScaleBranchName = (payload: PlanetScaleWebhookPayload): string => {
	const name = payload.resource?.name
	return typeof name === "string" && name.length > 0 ? name : "unknown-branch"
}

const branchName = planetScaleBranchName

/**
 * Deploy-request identity, so a webhook delivery and the REST backfill of the
 * same transition collapse onto one timeline row. `number` is what PlanetScale
 * shows in its UI; `id` is the fallback for payload shapes that omit it.
 */
export const deployRequestNumber = (payload: PlanetScaleWebhookPayload): string => {
	const number = payload.resource?.number
	if (typeof number === "number" || typeof number === "string") return String(number)
	const id = payload.resource?.id
	return typeof id === "string" || typeof id === "number" ? String(id) : ""
}

/** The lifecycle state a `deploy_request.*` / `branch.*` event represents. */
const stateFromEvent = (event: string): string | null => {
	return Option.getOrNull(Option.map(Str.indexOf(".")(event), (dot) => Str.slice(dot + 1)(event)))
}

/** The events Maple subscribes its registered webhooks to: every one the map below acts on. */
export const PLANETSCALE_WEBHOOK_EVENTS = [
	"branch.out_of_memory",
	"branch.anomaly",
	"cluster.storage",
	"keyspace.storage",
	"deploy_request.opened",
	"deploy_request.queued",
	"deploy_request.in_progress",
	"deploy_request.pending_cutover",
	"deploy_request.schema_applied",
	"deploy_request.errored",
	"deploy_request.reverted",
	"deploy_request.closed",
	"branch.ready",
	"branch.sleeping",
	"branch.primary_promoted",
	"branch.start_maintenance",
	"database.access_request",
] as const

/**
 * Exhaustive event map.
 *
 * Health events become triage issues *and* timeline markers. Lifecycle events
 * (deploys, branch state changes) are too low-signal to be issues but are
 * exactly what makes a chart readable — "CPU tripled" is noise until it sits
 * next to "schema applied" — so they are persisted as timeline rows.
 */
export const classifyPlanetScaleEvent = (event: string): PlanetScaleEventAction => {
	switch (event) {
		case "branch.out_of_memory":
			return {
				action: "issue",
				severity: "high",
				title: "PlanetScale branch out of memory",
				describe: (payload) =>
					`Branch ${branchName(payload)} of ${payload.database ?? "unknown"} was restarted after running out of memory.`,
				timeline: {
					category: "branch",
					state: "out_of_memory",
					title: (payload) => `${branchName(payload)} restarted — out of memory`,
				},
			}
		case "branch.anomaly":
			return {
				action: "issue",
				severity: "high",
				title: "PlanetScale detected an anomaly",
				describe: (payload) =>
					`PlanetScale detected a performance anomaly on branch ${branchName(payload)} of ${payload.database ?? "unknown"}.`,
				timeline: {
					category: "branch",
					state: "anomaly",
					title: (payload) => `Anomaly detected on ${branchName(payload)}`,
				},
			}
		case "cluster.storage":
		case "keyspace.storage":
			return {
				action: "issue",
				severity: "medium",
				title: "PlanetScale storage threshold reached",
				describe: (payload) =>
					`${payload.database ?? "A database"} crossed a storage usage threshold — review retention or scale the cluster.`,
				timeline: {
					category: event === "cluster.storage" ? "cluster" : "keyspace",
					state: "storage_threshold",
					title: () => "Storage threshold crossed",
				},
			}
		case "deploy_request.opened":
		case "deploy_request.queued":
		case "deploy_request.in_progress":
		case "deploy_request.pending_cutover":
		case "deploy_request.schema_applied":
		case "deploy_request.errored":
		case "deploy_request.reverted":
		case "deploy_request.closed":
			return {
				action: "timeline",
				timeline: {
					category: "deploy_request",
					state: stateFromEvent(event),
					title: (payload) => {
						const number = deployRequestNumber(payload)
						const label = number === "" ? "Deploy request" : `Deploy request #${number}`
						return `${label} ${DEPLOY_STATE_VERB[event] ?? stateFromEvent(event)}`
					},
				},
			}
		case "branch.ready":
		case "branch.sleeping":
		case "branch.primary_promoted":
		case "branch.start_maintenance":
			return {
				action: "timeline",
				timeline: {
					category: "branch",
					state: stateFromEvent(event),
					title: (payload) =>
						`${branchName(payload)} ${BRANCH_STATE_VERB[event] ?? stateFromEvent(event)}`,
				},
			}
		case "database.access_request":
			return {
				action: "timeline",
				timeline: {
					category: "database",
					state: "access_request",
					title: (payload) => `Access requested for ${payload.database ?? "the database"}`,
				},
			}
		case "webhook.test":
			return { action: "test" }
		default:
			// Forward-compatible: unknown events are acknowledged and logged, never
			// rejected — PlanetScale retries failing deliveries.
			return { action: "log" }
	}
}

const DEPLOY_STATE_VERB: Record<string, string> = {
	"deploy_request.opened": "opened",
	"deploy_request.queued": "queued",
	"deploy_request.in_progress": "deploying",
	"deploy_request.pending_cutover": "pending cutover",
	"deploy_request.schema_applied": "applied its schema",
	"deploy_request.errored": "failed",
	"deploy_request.reverted": "was reverted",
	"deploy_request.closed": "closed",
} satisfies Record<string, string>

const BRANCH_STATE_VERB: Record<string, string> = {
	"branch.ready": "is ready",
	"branch.sleeping": "went to sleep",
	"branch.primary_promoted": "was promoted to primary",
	"branch.start_maintenance": "entered maintenance",
} satisfies Record<string, string>

/**
 * PlanetScale webhook `timestamp` is epoch SECONDS; the deploy-request REST
 * backfill carries milliseconds. Both are truncated to the second so the same
 * transition from either source lands on one row under the dedupe index.
 */
export const truncateToSecond = (epochMs: number): number => Math.floor(epochMs / 1000) * 1000

export interface InsertPlanetScaleEventInput {
	readonly orgId: OrgId
	readonly databaseName: string
	readonly branchName: string
	readonly category: typeof PlanetScaleEventCategory.Type
	readonly eventType: string
	readonly state: string | null
	readonly externalId: string
	readonly title: string
	readonly source: "webhook" | "backfill"
	readonly actorLogin?: string | null
	readonly url?: string | null
	readonly payload?: Record<string, unknown> | null
	readonly occurredAtMs: number
	readonly createdAtMs: number
}

/**
 * Append one lifecycle event, idempotently. Queue redelivery and repeated
 * backfills both land on the dedupe index and become no-ops, so callers can
 * retry freely — `inserted` reports whether the row was new.
 *
 * `databaseId` is resolved best-effort from the inventory; a miss leaves it ""
 * because the read path keys on `databaseName` anyway, and the webhook payload
 * carries only the name.
 */
export const insertPlanetScaleEvent: (
	input: InsertPlanetScaleEventInput,
) => Effect.Effect<{ readonly inserted: boolean }, DatabaseError, Database> = Effect.fn(
	"PlanetScaleWebhookEvents.insertEvent",
)(function* (input: InsertPlanetScaleEventInput) {
	const database = yield* Database
	return yield* database.execute((db) =>
		Effect.gen(function* () {
			const known = yield* db.run(
				PG.from(PlanetscaleDatabases)
					.select("databaseId")
					.where(($) => [$.orgId.eq(input.orgId), $.name.eq(input.databaseName)])
					.limit(1),
			)

			const rows = yield* db.run(
				PG.insertInto(PlanetscaleEvents)
					.values({
						id: randomUUID(),
						orgId: input.orgId,
						databaseId: known[0]?.databaseId ?? "",
						databaseName: input.databaseName,
						branchName: input.branchName,
						category: input.category,
						eventType: input.eventType,
						state: input.state,
						externalId: input.externalId,
						title: input.title,
						source: input.source,
						actorLogin: input.actorLogin ?? null,
						url: input.url ?? null,
						payloadJson: input.payload ?? null,
						occurredAt: truncateToSecond(input.occurredAtMs),
						createdAt: input.createdAtMs,
					})
					.onConflictDoNothing()
					.returning("id"),
			)

			return { inserted: rows.length > 0 }
		}),
	)
})

const SYSTEM_INTEGRATIONS_AGENT_NAME = "system-integrations"

const decodeIssueId = Schema.decodeUnknownSync(ErrorIssueId)
const decodeEventId = Schema.decodeUnknownSync(ErrorIssueEventId)
const decodeActorId = Schema.decodeUnknownSync(ActorId)

/**
 * Synthetic dedupe key for webhook-backed issues. Real error fingerprints are
 * decimal UInt64 strings, so the `planetscale:` prefix can never collide inside
 * the UNIQUE(orgId, fingerprintHash) index.
 */
export const planetScaleIssueFingerprint = (database: string, event: string) =>
	`planetscale:${database}:${event}`

export interface UpsertPlanetScaleIssueInput {
	readonly orgId: OrgId
	readonly eventId: string
	readonly payload: PlanetScaleWebhookPayload
	readonly severity: IssueSeverity
	readonly title: string
	readonly description: string
	readonly timestamp: number
}

export interface UpsertPlanetScaleIssueResult {
	readonly issueId: ErrorIssueId | null
	readonly action: "created" | "reopened" | "refreshed" | "skipped"
}

/**
 * Create-or-refresh the triage issue backing a PlanetScale health event.
 * Database failures stay typed so the durable queue consumer can retry the
 * delivery. The event receipt makes redelivery idempotent; the fingerprint
 * groups distinct source occurrences into the same issue.
 */
export const upsertPlanetScaleIssue: (
	input: UpsertPlanetScaleIssueInput,
) => Effect.Effect<UpsertPlanetScaleIssueResult, DatabaseError, Database> = Effect.fn(
	"PlanetScaleWebhookEvents.upsertIssue",
)(function* (input: UpsertPlanetScaleIssueInput) {
	const database = yield* Database
	const databaseName = input.payload.database ?? "unknown"
	const fingerprintHash = planetScaleIssueFingerprint(databaseName, input.payload.event)
	const serviceName = `planetscale/${databaseName}`
	const actorTimestamp = yield* Clock.currentTimeMillis
	const sourceRefJson = {
		provider: "planetscale",
		event: input.payload.event,
		database: databaseName,
		organization: input.payload.organization ?? null,
		resource: input.payload.resource ?? null,
	}

	return yield* database
		.execute((db) =>
			db.transaction(
				Effect.gen(function* () {
					// Distinct source events can share one issue fingerprint and queue batches
					// process concurrently. Serialize that aggregate before claiming a receipt
					// so every committed receipt corresponds to exactly one applied occurrence.
					yield* db.execute(
						Orm.sql`select pg_advisory_xact_lock(hashtext(${input.orgId}), hashtext(${fingerprintHash}))`,
					)
					const receipt = yield* db.run(
						PG.insertInto(PlanetscaleIssueReceipts)
							.values({
								orgId: input.orgId,
								eventId: input.eventId,
								processedAt: actorTimestamp,
							})
							.onConflictDoNothing()
							.returning("eventId"),
					)
					if (receipt.length === 0) {
						const [existing] = yield* db.run(
							PG.from(ErrorIssues)
								.select("id")
								.where(($) => [
									$.orgId.eq(input.orgId),
									$.fingerprintHash.eq(fingerprintHash),
								])
								.limit(1),
						)
						// A receipt survives hard deletion of its issue; redelivery stays consumed.
						return { issueId: existing?.id ?? null, action: "skipped" as const }
					}

					const ensureActor = Effect.gen(function* () {
						const selectActor = () =>
							db.run(
								PG.from(Actors)
									.select()
									.where(($) => [
										$.orgId.eq(input.orgId),
										$.type.eq("agent"),
										$.agentName.eq(SYSTEM_INTEGRATIONS_AGENT_NAME),
									])
									.limit(1),
							)
						const existing = yield* selectActor()
						if (existing[0] !== undefined) return existing[0].id
						yield* db.run(
							PG.insertInto(Actors)
								.values({
									id: decodeActorId(randomUUID()),
									orgId: input.orgId,
									type: "agent",
									userId: null,
									agentName: SYSTEM_INTEGRATIONS_AGENT_NAME,
									model: null,
									capabilitiesJson: ["system", "integration-issues"],
									createdBy: null,
									createdAt: actorTimestamp,
									lastActiveAt: actorTimestamp,
								})
								.onConflictDoNothing(),
						)
						const row = (yield* selectActor())[0]
						// The queue consumer retries on `DatabaseError`, so this unreachable
						// state keeps the failure class it always surfaced as.
						if (row === undefined) {
							return yield* new DatabaseError({
								message: "Failed to ensure system-integrations actor row",
								cause: undefined,
							})
						}
						return row.id
					})

					const recordEvent = (
						issueId: ErrorIssueId,
						actorId: ActorId,
						type: "created" | "state_change" | "regression",
						opts: {
							readonly fromState?: WorkflowState
							readonly toState?: WorkflowState
							readonly payload?: Record<string, unknown>
						},
					) =>
						db.run(
							PG.insertInto(ErrorIssueEvents).values({
								id: decodeEventId(randomUUID()),
								orgId: input.orgId,
								issueId,
								actorId,
								type,
								fromState: opts.fromState ?? null,
								toState: opts.toState ?? null,
								payloadJson: opts.payload ?? {},
								createdAt: input.timestamp,
							}),
						)

					const applyExistingIssue = (prior: ErrorIssueRow) =>
						Effect.gen(function* () {
							const issueId = prior.id
							// A wontfix issue with an active or indefinite snooze stays untouched.
							if (snoozeHolds(prior, input.timestamp))
								return { issueId, action: "skipped" as const }

							yield* db.run(
								PG.update(ErrorIssues)
									.set(($) => ({
										lastSeenAt: input.timestamp,
										occurrenceCount: $.occurrenceCount.add(1),
										exceptionMessage: input.description,
										sourceRefJson,
										updatedAt: input.timestamp,
									}))
									.where(($) => [$.orgId.eq(input.orgId), $.id.eq(prior.id)]),
							)

							const reopen = issueReopenFor(prior, input.timestamp)
							if (reopen === null) return { issueId, action: "refreshed" as const }

							// The row is locked FOR UPDATE above, so this guard only ever trips on a
							// writer that skipped the lock; a lost reopen is then an ordinary refresh.
							const reopened = yield* applyIssueReopen(
								db,
								input.orgId,
								prior.id,
								reopen,
								input.timestamp,
							).pipe(
								Effect.as(true),
								Effect.catchTag("@maple/backend/TransitionConflictError", () =>
									Effect.succeed(false),
								),
							)
							if (!reopened) return { issueId, action: "refreshed" as const }
							const actorId = yield* ensureActor
							yield* recordEvent(issueId, actorId, "state_change", {
								fromState: reopen.fromState,
								toState: reopen.toState,
								payload: { viaRegression: true, event: input.payload.event },
							})
							yield* recordEvent(issueId, actorId, "regression", {
								payload: { event: input.payload.event, database: databaseName },
							})
							return { issueId, action: "reopened" as const }
						})

					const lockIssue = PG.from(ErrorIssues)
						.select()
						.where(($) => [$.orgId.eq(input.orgId), $.fingerprintHash.eq(fingerprintHash)])
						.limit(1)
						.forUpdate()

					const prior: ErrorIssueRow | undefined = (yield* db.run(lockIssue))[0]

					if (prior !== undefined) return yield* applyExistingIssue(prior)

					const candidateId = decodeIssueId(randomUUID())
					// The transaction-scoped fingerprint lock protects the absent-row gap.
					// Keep the conflict handling defensive for writers that predate the lock.
					const claimed = yield* db.run(
						PG.insertInto(ErrorIssues)
							.values({
								id: candidateId,
								orgId: input.orgId,
								kind: "integration",
								sourceRefJson,
								fingerprintHash,
								serviceName,
								exceptionType: input.title,
								exceptionMessage: input.description,
								errorLabel: input.title,
								topFrame: "",
								workflowState: "triage",
								priority: 3,
								severity: input.severity,
								severitySource: "detector",
								assignedActorId: null,
								leaseHolderActorId: null,
								leaseExpiresAt: null,
								claimedAt: null,
								notes: null,
								firstSeenAt: input.timestamp,
								lastSeenAt: input.timestamp,
								occurrenceCount: 1,
								resolvedAt: null,
								resolvedByActorId: null,
								snoozeUntil: null,
								archivedAt: null,
								createdAt: input.timestamp,
								updatedAt: input.timestamp,
							})
							.onConflictDoNothing({ target: ["orgId", "fingerprintHash"] })
							.returning("id"),
					)

					const insertedId = claimed[0]?.id
					if (insertedId !== undefined) {
						const actorId = yield* ensureActor
						yield* recordEvent(insertedId, actorId, "created", {
							toState: "triage",
							payload: sourceRefJson,
						})
						return { issueId: insertedId, action: "created" as const }
					}
					// A writer outside this lock won. Re-read it under a row lock and apply
					// this distinct occurrence instead of committing a receipt-only skip.
					const winner = (yield* db.run(lockIssue))[0]
					if (winner === undefined) {
						return yield* new PlanetScaleIssueConflictUnresolved({
							message: "PlanetScale issue conflict winner was not visible in the transaction",
							orgId: input.orgId,
							fingerprintHash,
						})
					}
					return yield* applyExistingIssue(winner)
				}),
			),
		)
		.pipe(
			Effect.catchTag("@maple/backend/planetscale/PlanetScaleIssueConflictUnresolved", (error) =>
				Effect.fail(new DatabaseError({ message: error.message, cause: error })),
			),
		)
})
