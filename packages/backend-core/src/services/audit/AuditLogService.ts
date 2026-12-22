import { randomUUID } from "node:crypto"
import { HttpServerRequest } from "effect/http"
import { AuditLogPersistenceError, CurrentTenant } from "@maple/domain/http"
import type { AuditActorType, AuditChanges, AuditLogSource, AuditOutcome } from "@maple/domain/http"
import type { ActorId, ApiKeyId, OrgId, UserId } from "@maple/primitives"
import { AuditLogEntryId as AuditLogEntryIdSchema } from "@maple/primitives"
import * as CH from "@maple/query-engine/ch"
import {
	Number as Num,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	Metric,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { runAfterResponse } from "@maple/backend-platform/after-response"
import { AuditEventsQueueProducer } from "@maple/backend-platform/bindings"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { CurrentAuditActor } from "@maple/backend-core/auth/audit-actor"
import { AUDIT_ACCESS_ACTION_SUFFIXES, isAuditAccessAction } from "@maple/domain/audit-actions"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { AuditTrailService } from "@maple/backend-core/audit-trail/AuditTrailService"
import { mapleAuditTrailEvents } from "@maple/backend-core/audit-trail/providers/maple"
import { type AuditAction, auditResourceFields, type AuditResourceIdOption } from "./audit-actions"
import { type AuditActorRef, auditAttribution, impersonationMetadata } from "./audit-attribution"
import {
	AuditLogEvent,
	type AuditLogEntry,
	auditEventToEntry,
	auditEventToRow,
	decodeStoredAuditLogEntry,
	encodeAuditLogEventSync,
	storedRowToEntry,
} from "./audit-event"

const decodeAuditLogEntryIdSync = Schema.decodeUnknownSync(AuditLogEntryIdSchema)

class AuditQueueSendError extends Schema.TaggedError<AuditQueueSendError>()(
	"@maple/backend/services/audit/AuditQueueSendError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

export const AUDIT_LOG_DATASOURCE = "audit_log"

/**
 * A healthy queue send is tens of ms; 2s bounds a stalling broker. The send runs after the
 * response, so a timeout is retried once and only then dropped (see {@link auditDroppedTotal}).
 */
export const AUDIT_QUEUE_SEND_TIMEOUT = "2 seconds"

/** Entries lost because the queue send failed on both attempts. Any non-zero value is lost evidence. */
export const auditDroppedTotal = Metric.counter("maple.audit.dropped", {
	description: "Audit entries dropped after the queue send failed twice",
	incremental: true,
})

/** The drop is loud on every channel: counter, span attribute and an Error log. */
const reportDropped = (event: AuditLogEvent, error: AuditQueueSendError) =>
	Effect.all(
		[
			Metric.update(auditDroppedTotal, 1),
			Effect.annotateCurrentSpan("maple.audit.dropped", true),
			Effect.logError("Audit entry dropped: queue send failed twice").pipe(
				Effect.annotateLogs({
					orgId: event.orgId,
					action: event.action,
					entryId: event.id,
					error: error.message,
				}),
			),
		],
		{ discard: true },
	)

const toPersistenceError = (error: { readonly _tag: string; readonly message?: string }) =>
	new AuditLogPersistenceError({ message: error.message ?? error._tag, cause: error })

export type { AuditActorRef }

export type AuditLogRecordInput<A extends AuditAction = AuditAction> = {
	readonly orgId: OrgId
	readonly actor: AuditActorRef
	readonly source: AuditLogSource
	/** Declared in `AuditResources`; the row's `resource_type` is derived from it. */
	readonly action: A
	/** Defaults to `"allowed"`; denied attempts pass `"denied"` + `denialReason`. */
	readonly outcome?: AuditOutcome
	readonly denialReason?: string
	readonly affectedUserId?: UserId
	readonly changes?: AuditChanges | undefined
	readonly metadata?: Record<string, unknown>
	readonly requestId?: string
	readonly originIp?: string
	readonly originCountry?: string
} & AuditResourceIdOption<A>

export interface AuditLogListFilters {
	readonly actorType?: AuditActorType
	/** At most one of the three actor-identity filters is set per request. */
	readonly userId?: UserId
	readonly apiKeyId?: ApiKeyId
	readonly actorId?: ActorId
	readonly affectedUserId?: UserId
	readonly action?: string
	readonly outcome?: AuditOutcome
	readonly resourceType?: string
	/** Matches the stored public form (e.g. `dash_…`). */
	readonly resourceId?: string
	/** Field name that an update's diff must have touched. */
	readonly changedField?: string
	readonly requestId?: string
	readonly sinceMs?: number
	readonly untilMs?: number
	/** Keyset cursor: only entries that sort after this `(occurredAtMs, id)`, newest first. */
	readonly before?: { readonly occurredAtMs: number; readonly id: string }
	/** Leave out actions ending in any of these, before the limit; see {@link AUDIT_ACCESS_ACTION_SUFFIXES}. */
	readonly excludeActionSuffixes?: ReadonlyArray<string>
	/**
	 * `changes`: no data access (see {@link AUDIT_ACCESS_ACTION_SUFFIXES}) unless it was denied.
	 * `access`: only data access.
	 */
	readonly actionKind?: "changes" | "access"
	readonly limit: number
	readonly offset: number
}

export { AUDIT_ACCESS_ACTION_SUFFIXES }

export interface AuditLogServiceApi {
	/**
	 * Append one entry: published to the audit events queue when the binding is
	 * present (the consumer performs the warehouse write, retried by the queue
	 * and parked in the DLQ after that), written straight to the warehouse only
	 * where there is no queue at all — local dev, crons, the consumer itself —
	 * none of which are serving a response.
	 * Never fails: an action that succeeded must not 500 because its audit
	 * write did not — terminal failures are logged and swallowed.
	 */
	readonly record: <A extends AuditAction>(input: AuditLogRecordInput<A>) => Effect.Effect<void>
	readonly list: (
		orgId: OrgId,
		filters: AuditLogListFilters,
	) => Effect.Effect<ReadonlyArray<AuditLogEntry>, AuditLogPersistenceError>
}

const makeEvent = <A extends AuditAction>(input: AuditLogRecordInput<A>, nowMs: number) => {
	const resource = auditResourceFields(input.action, input.resourceId)
	return new AuditLogEvent({
		orgId: input.orgId,
		id: decodeAuditLogEntryIdSync(randomUUID()),
		actorType: input.actor.type,
		...Option.match(Option.fromUndefinedOr(input.actor.userId), {
			onNone: () => undefined,
			onSome: (userId) => ({ userId }),
		}),
		...Option.match(Option.fromUndefinedOr(input.actor.apiKeyId), {
			onNone: () => undefined,
			onSome: (apiKeyId) => ({ apiKeyId }),
		}),
		...Option.match(Option.fromUndefinedOr(input.actor.actorId), {
			onNone: () => undefined,
			onSome: (actorId) => ({ actorId }),
		}),
		...Option.match(Option.fromUndefinedOr(input.actor.label), {
			onNone: () => undefined,
			onSome: (label) => ({ actorLabel: label }),
		}),
		...Option.match(Option.fromUndefinedOr(input.affectedUserId), {
			onNone: () => undefined,
			onSome: (affectedUserId) => ({ affectedUserId }),
		}),
		source: input.source,
		action: input.action,
		outcome: input.outcome ?? "allowed",
		...Option.match(Option.fromUndefinedOr(input.denialReason), {
			onNone: () => undefined,
			onSome: (denialReason) => ({ denialReason }),
		}),
		resourceType: resource.resourceType,
		...Option.match(Option.fromUndefinedOr(resource.resourceId), {
			onNone: () => undefined,
			onSome: (resourceId) => ({ resourceId }),
		}),
		...Option.match(Option.fromUndefinedOr(input.changes), {
			onNone: () => undefined,
			onSome: (changes) => ({ changes }),
		}),
		...Option.match(Option.fromUndefinedOr(input.metadata), {
			onNone: () => undefined,
			onSome: (metadata) => ({ metadata }),
		}),
		...Option.match(Option.fromUndefinedOr(input.requestId), {
			onNone: () => undefined,
			onSome: (requestId) => ({ requestId }),
		}),
		...Option.match(Option.fromUndefinedOr(input.originIp), {
			onNone: () => undefined,
			onSome: (originIp) => ({ originIp }),
		}),
		...Option.match(Option.fromUndefinedOr(input.originCountry), {
			onNone: () => undefined,
			onSome: (originCountry) => ({ originCountry }),
		}),
		occurredAtMs: nowMs,
	})
}

/** Self-observability: refused attempts are the entries worth alerting on. */
const logDenied = (event: AuditLogEvent) =>
	event.outcome === "denied"
		? Effect.logWarning("Audit: denied action").pipe(
				Effect.annotateLogs({
					orgId: event.orgId,
					action: event.action,
					actorType: event.actorType,
					denialReason: event.denialReason ?? "",
				}),
			)
		: Effect.void

/**
 * `record` never fails: swallow typed failures and defects — an action that
 * succeeded must not 500 because its audit write did not — but let interrupts
 * propagate so fiber teardown never triggers a stray write.
 */
const neverFail =
	(action: string) =>
	<E, R>(write: Effect.Effect<void, E, R>): Effect.Effect<void, never, R> =>
		write.pipe(
			Effect.catch((error) => Effect.logWarning("Audit log write failed", { action, cause: error })),
			Effect.catchDefect((defect) =>
				Effect.logWarning("Audit log write failed", { action, cause: defect }),
			),
		)

/**
 * One queue send, retried once, is the whole write path wherever a queue exists:
 * no direct-write fallback, which would add a warehouse round trip exactly when the
 * platform is degraded. Direct writes are for runtimes with no queue binding at all.
 */
const sendToQueue = (queue: AuditEventsQueueProducer["Service"]) => (event: AuditLogEvent) =>
	queue.sendBatch([{ body: encodeAuditLogEventSync(event) }]).pipe(
		Effect.mapError((cause) => new AuditQueueSendError({ message: "Audit queue send failed", cause })),
		// A Queues brown-out that stalls rather than rejects must not
		// hang the response: 2s is far above a healthy send's latency
		// yet bounds the worst case.
		Effect.timeout(AUDIT_QUEUE_SEND_TIMEOUT),
		Effect.catchTag("TimeoutError", (error) =>
			Effect.fail(new AuditQueueSendError({ message: "Audit queue send timed out", cause: error })),
		),
		Effect.retry({ times: 1 }),
		Effect.catchTag("@maple/backend/services/audit/AuditQueueSendError", (error) =>
			reportDropped(event, error),
		),
	)

const makeRecord = <E extends { readonly _tag: string }>(path: {
	readonly publish: (event: AuditLogEvent) => Effect.Effect<void, E>
	readonly deferred: boolean
}): AuditLogServiceApi["record"] => {
	const write = Effect.fn("AuditLogService.record")(function* (event: AuditLogEvent) {
		yield* logDenied(event)
		yield* path.publish(event).pipe(neverFail(event.action))
	})
	// Stamped now, sent after the response: the send was ~80 ms on every audited read.
	// Only a queue send is deferred. A direct write retries for longer than the
	// platform keeps `waitUntil` work alive, so it stays on the response path.
	return (input) =>
		Effect.flatMap(Clock.currentTimeMillis, (now) =>
			path.deferred ? runAfterResponse(write(makeEvent(input, now))) : write(makeEvent(input, now)),
		)
}

/** The suffix exclusion a listing applies: the caller's own, or the one `actionKind` implies. */
const actionSuffixOpts = (filters: AuditLogListFilters) => {
	if (filters.actionKind === "changes")
		return {
			excludeActionSuffixes: [
				...(filters.excludeActionSuffixes ?? []),
				...AUDIT_ACCESS_ACTION_SUFFIXES,
			],
			keepDeniedExcluded: true,
		}
	return {
		...Option.match(Option.fromUndefinedOr(filters.excludeActionSuffixes), {
			onNone: () => undefined,
			onSome: (excludeActionSuffixes) => ({ excludeActionSuffixes }),
		}),
		...(filters.actionKind === "access"
			? { onlyActionSuffixes: AUDIT_ACCESS_ACTION_SUFFIXES }
			: undefined),
	}
}

/** Which optional filters bind, and the parameter values behind them. */
const listQueryInputs = (orgId: OrgId, filters: AuditLogListFilters) => {
	const since = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(filters.sinceMs), DateTime.makeUnsafe),
	)
	const until = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(filters.untilMs), DateTime.makeUnsafe),
	)
	const beforeOccurredAt = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(filters.before), (before) =>
			DateTime.makeUnsafe(before.occurredAtMs),
		),
	)
	const opts: CH.AuditLogEntriesOpts = {
		actorType: filters.actorType !== undefined,
		userId: filters.userId !== undefined,
		apiKeyId: filters.apiKeyId !== undefined,
		actorId: filters.actorId !== undefined,
		affectedUserId: filters.affectedUserId !== undefined,
		action: filters.action !== undefined,
		outcome: filters.outcome !== undefined,
		resourceType: filters.resourceType !== undefined,
		resourceId: filters.resourceId !== undefined,
		changedField: filters.changedField !== undefined,
		requestId: filters.requestId !== undefined,
		since: since !== undefined,
		until: until !== undefined,
		before: filters.before !== undefined,
		...actionSuffixOpts(filters),
		limit: filters.limit,
		offset: filters.offset,
	}
	const values = {
		orgId,
		...Option.match(Option.fromUndefinedOr(filters.actorType), {
			onNone: () => undefined,
			onSome: (actorType) => ({ actorType }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.userId), {
			onNone: () => undefined,
			onSome: (userId) => ({ userId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.apiKeyId), {
			onNone: () => undefined,
			onSome: (apiKeyId) => ({ apiKeyId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.actorId), {
			onNone: () => undefined,
			onSome: (actorId) => ({ actorId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.affectedUserId), {
			onNone: () => undefined,
			onSome: (affectedUserId) => ({ affectedUserId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.action), {
			onNone: () => undefined,
			onSome: (action) => ({ action }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.outcome), {
			onNone: () => undefined,
			onSome: (outcome) => ({ outcome }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.resourceType), {
			onNone: () => undefined,
			onSome: (resourceType) => ({ resourceType }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.resourceId), {
			onNone: () => undefined,
			onSome: (resourceId) => ({ resourceId }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.changedField), {
			onNone: () => undefined,
			onSome: (changedField) => ({ changedField }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.requestId), {
			onNone: () => undefined,
			onSome: (requestId) => ({ requestId }),
		}),
		...Option.match(Option.fromUndefinedOr(since), {
			onNone: () => undefined,
			onSome: (since) => ({ since }),
		}),
		...Option.match(Option.fromUndefinedOr(until), {
			onNone: () => undefined,
			onSome: (until) => ({ until }),
		}),
		...(beforeOccurredAt !== undefined && filters.before !== undefined
			? { beforeOccurredAt, beforeId: filters.before.id }
			: undefined),
	}
	return { opts, values }
}

export class AuditLogService extends Context.Service<AuditLogService, AuditLogServiceApi>()(
	"@maple/backend/services/AuditLogService",
	{
		make: Effect.gen(function* () {
			const warehouse = yield* WarehouseQueryService
			const trail = yield* AuditTrailService
			// Optional so tests and hosts without the queue (the alerting Worker,
			// the CLI) fall back to direct writes.
			const queue = yield* Effect.serviceOption(AuditEventsQueueProducer)

			// One row through the managed ingest pipeline. `ingest` is pinned to
			// Tinybird regardless of the org's read backend, which is the point:
			// the audit log is Maple's record and never lands in a BYO warehouse.
			// Best effort: `record` drops a failed write anyway, so the insert logs
			// it at Warn instead of leaving an Error span that opens an issue. A rare
			// duplicate entry after a 520 beats a lost one, so it retries transients.
			const writeDirect = (event: AuditLogEvent) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					yield* warehouse.ingest(
						systemTenant(event.orgId, ALERTING_SYSTEM_USER_ID),
						AUDIT_LOG_DATASOURCE,
						[auditEventToRow(event, now)],
						{ bestEffort: true, retryTransient: true },
					)
					// A change or a refusal also goes to the unified audit trail, dropped the same way.
					// Logged under its own name: here the entry is stored and only its copy is missing.
					yield* trail
						.write(event.orgId, mapleAuditTrailEvents([event]), { bestEffort: true })
						.pipe(
							Effect.catch((cause) =>
								Effect.logWarning("Audit trail copy failed", { action: event.action, cause }),
							),
						)
				})

			const record = makeRecord(
				Option.match(queue, {
					onNone: () => ({ publish: writeDirect, deferred: false }),
					onSome: (bound) => ({ publish: sendToQueue(bound), deferred: true }),
				}),
			)

			const list: AuditLogServiceApi["list"] = Effect.fn("AuditLogService.list")(
				function* (orgId, filters) {
					const { opts, values } = listQueryInputs(orgId, filters)
					const rows = yield* warehouse
						.compiledQuery(
							systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
							CH.compile(CH.auditLogEntriesQuery(opts), values),
							{ profile: "list", context: "auditLogEntries" },
						)
						.pipe(Effect.mapError(toPersistenceError))
					const entries = yield* Effect.forEach(rows, (row) =>
						decodeStoredAuditLogEntry(row).pipe(
							Effect.mapBoth({
								onSuccess: (decoded) => storedRowToEntry(orgId, decoded),
								onFailure: (error) =>
									new AuditLogPersistenceError({
										message: "Stored audit entry failed to decode",
										cause: error,
									}),
							}),
						),
					)
					// A redelivered event the ReplacingMergeTree has not merged yet is
					// the same entry twice; one copy is enough.
					const seen = new Set<string>()
					return Arr.filter(
						entries,
						(entry) => !seen.has(entry.id) && seen.add(entry.id) !== undefined,
					)
				},
			)

			return { record, list }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(WarehouseQueryService.layer, AuditTrailService.layer)),
	)

	/**
	 * Records through the queue only, for a Worker that always binds it and never lists entries:
	 * it needs no warehouse access.
	 */
	static readonly layerQueueOnly = Layer.effect(
		this,
		Effect.map(AuditEventsQueueProducer, (queue) =>
			AuditLogService.of({
				record: makeRecord({ publish: sendToQueue(queue), deferred: true }),
				list: () =>
					Effect.fail(
						new AuditLogPersistenceError({ message: "This Worker does not read the audit log" }),
					),
			}),
		),
	)

	/**
	 * Entries kept in process memory, with the same filter and ordering
	 * semantics as the warehouse query. For tests and anything else that must
	 * not reach a warehouse.
	 */
	static readonly layerMemory = Layer.sync(this, makeMemoryAuditLog)
}

/** The in-memory implementation behind `AuditLogService.layerMemory`; usable directly in a `Context`. */
export function makeMemoryAuditLog(): AuditLogServiceApi {
	const entries: Array<AuditLogEntry> = []
	const record: AuditLogServiceApi["record"] = (input) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const event = makeEvent(input, now)
			yield* logDenied(event)
			entries.push(auditEventToEntry(event, now))
		})
	const list: AuditLogServiceApi["list"] = (orgId, filters) =>
		Effect.succeed(
			Arr.filter(
				entries,
				(entry) =>
					entry.orgId === orgId &&
					(filters.actorType === undefined || entry.actorType === filters.actorType) &&
					(filters.userId === undefined || entry.userId === filters.userId) &&
					(filters.apiKeyId === undefined || entry.apiKeyId === filters.apiKeyId) &&
					(filters.actorId === undefined || entry.actorId === filters.actorId) &&
					(filters.affectedUserId === undefined ||
						entry.affectedUserId === filters.affectedUserId) &&
					(filters.action === undefined || entry.action === filters.action) &&
					(filters.outcome === undefined || entry.outcome === filters.outcome) &&
					(filters.resourceType === undefined || entry.resourceType === filters.resourceType) &&
					(filters.resourceId === undefined || entry.resourceId === filters.resourceId) &&
					(filters.changedField === undefined ||
						(entry.changedFields?.includes(filters.changedField) ?? false)) &&
					(filters.requestId === undefined || entry.requestId === filters.requestId) &&
					(filters.sinceMs === undefined || entry.occurredAt.getTime() >= filters.sinceMs) &&
					(filters.untilMs === undefined || entry.occurredAt.getTime() <= filters.untilMs) &&
					(filters.before === undefined ||
						entry.occurredAt.getTime() < filters.before.occurredAtMs ||
						(entry.occurredAt.getTime() === filters.before.occurredAtMs &&
							entry.id < filters.before.id)) &&
					!Arr.some(filters.excludeActionSuffixes ?? [], (suffix) =>
						Str.endsWith(suffix)(entry.action),
					) &&
					(filters.actionKind !== "changes" ||
						!isAuditAccessAction(entry.action) ||
						entry.outcome === "denied") &&
					(filters.actionKind !== "access" || isAuditAccessAction(entry.action)),
			)
				.sort((a, b) => {
					const byTime = Num.subtract(b.occurredAt.getTime(), a.occurredAt.getTime())
					if (byTime !== 0) return byTime
					return b.id < a.id ? -1 : b.id > a.id ? 1 : 0
				})
				.slice(filters.offset, Num.sum(filters.offset, filters.limit)),
		)
	return { record, list }
}

/** Request forensics for an audit entry, read off the Cloudflare request headers. */
export const httpRequestForensics = (request: HttpServerRequest.HttpServerRequest) => ({
	...Option.match(Option.fromUndefinedOr(request.headers["cf-ray"]), {
		onNone: () => undefined,
		onSome: (value) => ({ requestId: value }),
	}),
	...Option.match(Option.fromUndefinedOr(request.headers["cf-connecting-ip"]), {
		onNone: () => undefined,
		onSome: (value) => ({ originIp: value }),
	}),
	...Option.match(Option.fromUndefinedOr(request.headers["cf-ipcountry"]), {
		onNone: () => undefined,
		onSome: (value) => ({ originCountry: value }),
	}),
})

/** Forensics for the current request, or nothing outside an HTTP request. */
export const currentRequestForensics = Effect.gen(function* () {
	const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest)
	return Option.match(request, {
		onNone: () => ({}),
		onSome: httpRequestForensics,
	})
})

/**
 * Record an audit entry for the current authenticated HTTP request, deriving
 * the actor and surface from the tenant plus the auth middleware's
 * `CurrentAuditActor`, and request forensics (request id, origin) from the
 * Cloudflare headers. The credential kind and the surface both come from the
 * reference — an API-key or MCP request must not read back as a dashboard
 * session.
 */
export const recordHttpAudit = <A extends AuditAction>(
	action: A,
	opts?: {
		readonly changes?: AuditChanges | undefined
		readonly affectedUserId?: UserId
		readonly metadata?: Record<string, unknown>
	} & AuditResourceIdOption<A>,
) =>
	Effect.gen(function* () {
		const audit = yield* AuditLogService
		const tenant = yield* CurrentTenant.Context
		const info = yield* CurrentAuditActor
		const context = yield* currentRequestForensics
		const attribution = auditAttribution(tenant, info)
		const impersonation = impersonationMetadata(tenant.impersonation)
		const metadata =
			impersonation === undefined && opts?.metadata === undefined
				? undefined
				: { ...opts?.metadata, ...impersonation }
		// No reference means the request bypassed every auth middleware (internal
		// tokens, tests). Attribute to the tenant's user rather than inventing a
		// credential, but do not claim a surface the request may not have used.
		yield* audit.record({
			orgId: tenant.orgId,
			...attribution,
			action,
			...context,
			...opts,
			...Option.match(Option.fromUndefinedOr(metadata), {
				onNone: () => undefined,
				onSome: (metadata) => ({ metadata }),
			}),
		})
	})
