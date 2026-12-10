import type { DateTime } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { defineCondFn, from, param, paramPlaceholder } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam } from "../tables"
import { Array as Arr } from "effect"

/**
 * Which optional filters a listing applies. Every set flag binds a parameter of
 * the same name at compile time; the values themselves never enter the SQL.
 */
export interface AuditLogEntriesOpts {
	readonly actorType?: boolean
	readonly userId?: boolean
	readonly apiKeyId?: boolean
	readonly actorId?: boolean
	readonly affectedUserId?: boolean
	readonly action?: boolean
	readonly outcome?: boolean
	readonly resourceType?: boolean
	readonly resourceId?: boolean
	readonly changedField?: boolean
	readonly requestId?: boolean
	readonly since?: boolean
	readonly until?: boolean
	/** Keyset cursor: only entries that sort after `beforeOccurredAt` / `beforeId`, newest first. */
	readonly before?: boolean
	/**
	 * Leave out actions ending in any of these (`.read`, `.called`), before the
	 * limit. Fixed by the caller's code, never request input: they are inlined.
	 */
	readonly excludeActionSuffixes?: ReadonlyArray<string>
	/** Keep a denied entry even when its action is excluded: a refused read is still worth seeing. */
	readonly keepDeniedExcluded?: boolean
	/** Only actions ending in one of these. Inlined, like `excludeActionSuffixes`. */
	readonly onlyActionSuffixes?: ReadonlyArray<string>
	readonly limit: number
	readonly offset: number
}

const endsWith = defineCondFn<[CH.Expr<string>, string]>("endsWith")

const endsWithAny = (action: CH.Expr<string>, suffixes: ReadonlyArray<string>) =>
	CH.or(...Arr.map(suffixes, (suffix) => endsWith(action, suffix)))

/**
 * One org's audit log, newest first, deduplicated in SQL before pagination.
 * Pinned to the managed route: the table is written through `ingest` and does
 * not exist in a BYO ClickHouse. `GROUP BY occurredAt, id` collapses unmerged
 * `ReplacingMergeTree` duplicates before `LIMIT`/`OFFSET` (the managed
 * warehouse refuses `FINAL`), so a redelivered event never consumes a lookahead
 * slot and cuts pagination short.
 */
export function auditLogEntriesQuery(opts: AuditLogEntriesOpts) {
	return from(Datasources.auditLog)
		.select(($) => ({
			id: $.Id,
			occurredAt: $.OccurredAt,
			recordedAt: CH.max_($.RecordedAt),
			actorType: CH.argMax($.ActorType, $.RecordedAt),
			userId: CH.argMax($.UserId, $.RecordedAt),
			apiKeyId: CH.argMax($.ApiKeyId, $.RecordedAt),
			actorId: CH.argMax($.ActorId, $.RecordedAt),
			actorLabel: CH.argMax($.ActorLabel, $.RecordedAt),
			affectedUserId: CH.argMax($.AffectedUserId, $.RecordedAt),
			source: CH.argMax($.Source, $.RecordedAt),
			action: CH.argMax($.Action, $.RecordedAt),
			outcome: CH.argMax($.Outcome, $.RecordedAt),
			denialReason: CH.argMax($.DenialReason, $.RecordedAt),
			resourceType: CH.argMax($.ResourceType, $.RecordedAt),
			resourceId: CH.argMax($.ResourceId, $.RecordedAt),
			changedFields: CH.argMax($.ChangedFields, $.RecordedAt),
			changes: CH.argMax($.Changes, $.RecordedAt),
			metadata: CH.argMax($.Metadata, $.RecordedAt),
			requestId: CH.argMax($.RequestId, $.RecordedAt),
			originIp: CH.argMax($.OriginIp, $.RecordedAt),
			originCountry: CH.argMax($.OriginCountry, $.RecordedAt),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			CH.whenTrue(!!opts.actorType, () => $.ActorType.eq(param.string("actorType"))),
			CH.whenTrue(!!opts.userId, () => $.UserId.eq(param.string("userId"))),
			CH.whenTrue(!!opts.apiKeyId, () => $.ApiKeyId.eq(param.string("apiKeyId"))),
			CH.whenTrue(!!opts.actorId, () => $.ActorId.eq(param.string("actorId"))),
			CH.whenTrue(!!opts.affectedUserId, () => $.AffectedUserId.eq(param.string("affectedUserId"))),
			CH.whenTrue(!!opts.action, () => $.Action.eq(param.string("action"))),
			CH.whenTrue(!!opts.outcome, () => $.Outcome.eq(param.string("outcome"))),
			CH.whenTrue(!!opts.resourceType, () => $.ResourceType.eq(param.string("resourceType"))),
			CH.whenTrue(!!opts.resourceId, () => $.ResourceId.eq(param.string("resourceId"))),
			// Array membership has no builder verb yet; the placeholder keeps the
			// value parameterised exactly like the typed comparisons above.
			opts.changedField
				? CH.rawCond(`has(ChangedFields, ${paramPlaceholder("string", "changedField")})`)
				: undefined,
			CH.whenTrue(!!opts.requestId, () => $.RequestId.eq(param.string("requestId"))),
			CH.whenTrue(!!opts.since, () => $.OccurredAt.gte(param.dateTime("since"))),
			CH.whenTrue(!!opts.until, () => $.OccurredAt.lte(param.dateTime("until"))),
			CH.whenTrue(!!opts.before, () =>
				$.OccurredAt.lt(param.dateTime("beforeOccurredAt")).or(
					$.OccurredAt.eq(param.dateTime("beforeOccurredAt")).and(
						$.Id.lt(param.string("beforeId")),
					),
				),
			),
			opts.excludeActionSuffixes !== undefined && opts.excludeActionSuffixes.length > 0
				? opts.keepDeniedExcluded === true
					? CH.or(CH.not(endsWithAny($.Action, opts.excludeActionSuffixes)), $.Outcome.eq("denied"))
					: CH.not(endsWithAny($.Action, opts.excludeActionSuffixes))
				: undefined,
			opts.onlyActionSuffixes !== undefined && opts.onlyActionSuffixes.length > 0
				? endsWithAny($.Action, opts.onlyActionSuffixes)
				: undefined,
		])
		.groupBy("occurredAt", "id")
		.orderBy(["occurredAt", "desc"], ["id", "desc"])
		.limit(opts.limit)
		.offset(opts.offset)
		.format("JSON")
		.route("ingest")
}

/** One listed entry as the warehouse returns it: `''` for absent values, JSON text for documents. */
export interface AuditLogEntriesOutput {
	readonly id: string
	readonly occurredAt: DateTime.Utc
	readonly recordedAt: DateTime.Utc
	readonly actorType: string
	readonly userId: string
	readonly apiKeyId: string
	readonly actorId: string
	readonly actorLabel: string
	readonly affectedUserId: string
	readonly source: string
	readonly action: string
	readonly outcome: string
	readonly denialReason: string
	readonly resourceType: string
	readonly resourceId: string
	readonly changedFields: ReadonlyArray<string>
	readonly changes: string
	readonly metadata: string
	readonly requestId: string
	readonly originIp: string
	readonly originCountry: string
}
