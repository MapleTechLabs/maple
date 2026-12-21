import * as CH from "@maple-dev/effect-orm/expr"
import {
	type ColumnAccessor,
	defineCondFn,
	from,
	param,
	paramPlaceholder,
	subqueryCond,
} from "@maple-dev/effect-orm/clickhouse"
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
 * One org's audit log, newest first, deduplicated in SQL before pagination without
 * full-table `GROUP BY` hashing. Pinned to the managed route: the table is written
 * through `ingest` and does not exist in a BYO ClickHouse.
 *
 * Two-phase read on the `ReplacingMergeTree` sorting key `(OrgId, OccurredAt, Id)`
 * (the managed warehouse refuses `FINAL`):
 * 1. `pageKeys` scans only `(OccurredAt, Id)` plus any filtered columns in reverse
 *    primary-key order, collapsing unmerged duplicates via `DISTINCT ON (occurredAt, id)`
 *    (which ClickHouse lowers to `LIMIT 1 BY occurredAt, id`) before `LIMIT`/`OFFSET`
 *    so a redelivered event never consumes a lookahead slot and wide payload columns
 *    (`Changes`, `Metadata`) are never buffered across monthly partitions.
 * 2. The outer query seeks only those `(OccurredAt, Id)` keys via partition, min-max,
 *    and primary-key index pruning, then orders by `recordedAt DESC` with
 *    `DISTINCT ON (occurredAt, id)` so the latest unmerged copy wins.
 */
export function auditLogEntriesQuery(opts: AuditLogEntriesOpts) {
	const wherePredicates = ($: ColumnAccessor<typeof Datasources.auditLog.columns>) => [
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
				$.OccurredAt.eq(param.dateTime("beforeOccurredAt")).and($.Id.lt(param.string("beforeId"))),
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
	]

	const pageKeys = from(Datasources.auditLog)
		.select(($) => ({
			occurredAt: $.OccurredAt,
			id: $.Id,
		}))
		.distinctOn("occurredAt", "id")
		.where(wherePredicates)
		.orderBy(["occurredAt", "desc"], ["id", "desc"])
		.limit(opts.limit)
		.offset(opts.offset)

	return from(Datasources.auditLog)
		.select(($) => ({
			id: $.Id,
			occurredAt: $.OccurredAt,
			recordedAt: $.RecordedAt,
			actorType: $.ActorType,
			userId: $.UserId,
			apiKeyId: $.ApiKeyId,
			actorId: $.ActorId,
			actorLabel: $.ActorLabel,
			affectedUserId: $.AffectedUserId,
			source: $.Source,
			action: $.Action,
			outcome: $.Outcome,
			denialReason: $.DenialReason,
			resourceType: $.ResourceType,
			resourceId: $.ResourceId,
			changedFields: $.ChangedFields,
			changes: $.Changes,
			metadata: $.Metadata,
			requestId: $.RequestId,
			originIp: $.OriginIp,
			originCountry: $.OriginCountry,
		}))
		.distinctOn("occurredAt", "id")
		.where(($) => [
			...wherePredicates($),
			subqueryCond(pageKeys, (sql) => `(audit_log.OccurredAt, audit_log.Id) IN (${sql})`),
		])
		.orderBy(["occurredAt", "desc"], ["id", "desc"], ["recordedAt", "desc"])
		.limit(opts.limit)
		.format("JSON")
		.route("ingest")
}
