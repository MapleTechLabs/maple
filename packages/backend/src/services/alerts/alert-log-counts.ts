import { rawSqlIssue } from "@maple/domain/raw-sql"
import {
	alertRuleIntervalMinutes,
	canonicalJSON,
	ENGINE_UNGROUPED_GROUP_KEY,
	formatWarehouseDateTime,
} from "@maple/query-engine"
import type { GroupedAlertObservation, QueryEngineEvaluationError } from "@maple/query-engine/runtime"
import { Array as Arr, Cause, Effect, Number as Num, Record as Rec, String as Str } from "effect"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import type { QueryEngineServiceApi } from "@maple/backend/services/warehouse/QueryEngineService"
import { evaluationErrorKind, isQueryLimitFailure } from "./alert-evaluation-errors"
import type { StoredAlertRuleRow } from "./AlertRuleModel"

// Lift only complete, case-sensitive shapes. No arbitrary expressions, comments,
// escaped literals, aliases or nested queries. Everything else runs unchanged.
const literal = String.raw`'[^'\\\r\n]*'`
const list = String.raw`${literal}(?:\s*,\s*${literal})*`
const attribute = String.raw`(?:LogAttributes|ResourceAttributes)\[${literal}\]`
const field = String.raw`(?:Body|SeverityText|${attribute})`
const comparison = String.raw`(?:(?:=|!=|\bLIKE\b)\s*${literal}|\b(?:NOT\s+)?IN\b\s*\(\s*${list}\s*\))`
const bodySearch = String.raw`\(\s*endsWith\(Body,\s*${literal}\)\s+OR\s+startsWith\(Body,\s*${literal}\)\s+OR\s+positionCaseInsensitive\(Body,\s*${literal}\)\s*>\s*0\s*\)`
const filter = String.raw`(?:${field}\s*${comparison}|SeverityNumber\s*>=\s*\d{1,3}|${bodySearch})`
const where = String.raw`FROM\s+logs\s+WHERE\s+\$__orgFilter\s+AND\s+\$__timeFilter\(Timestamp\)\s+AND\s+`
const predicate = String.raw`(?<predicate>ServiceName\s*(?:=\s*(?<service>${literal})|\bIN\s*\(\s*(?<services>${list})\s*\))(?<tail>(?:\s+AND\s+${filter})*))`
const scalar = new RegExp(String.raw`^SELECT\s+count\(\)\s+AS\s+value\s+${where}${predicate}$`)
const part = String.raw`(?:${attribute}|Body|ServiceName|${literal})`
const group = String.raw`(?<key>ServiceName|${attribute}|concat\(${part}(?:\s*,\s*${part})+\))`
const alias = "(?:group|`group`)"
const grouped = new RegExp(
	String.raw`^SELECT\s+${group}\s+AS\s+${alias}\s*,\s*count\(\)\s+AS\s+value(?<samples>\s*,\s*count\(\)\s+AS\s+samples)?\s+${where}${predicate}\s+GROUP\s+BY\s+${alias}$`,
)
// The mandatory half-open Timestamp filter puts all rows in the same scheduler
// bucket. Preview queries retain the original bucket expression and ordering.
const bucketed = new RegExp(
	String.raw`^SELECT\s+\$__timeGroup\(Timestamp\)\s+AS\s+bucket\s*,\s*${group}\s+AS\s+${alias}\s*,\s*count\(\)\s+AS\s+value\s+${where}${predicate}\s+GROUP\s+BY\s+bucket\s*,\s*${alias}(?:\s+ORDER\s+BY\s+bucket)?$`,
)

type CountRule = Pick<
	StoredAlertRuleRow,
	| "signalType"
	| "orgId"
	| "rawQuerySql"
	| "windowMinutes"
	| "evaluationIntervalMinutes"
	| "slowedIntervalMinutes"
>
export type LogCountRead = Effect.Effect<
	ReadonlyArray<GroupedAlertObservation> | undefined,
	QueryEngineEvaluationError
>

// Bound both the number of predicates evaluated per log and the resulting SQL.
const MAX_COUNTS = 8
const MAX_COUNT_SQL_LENGTH = 2_000

interface Count {
	readonly predicate: string
	readonly tail: string
	readonly service: string
	readonly key: string | undefined
	readonly samples: boolean
}

const parseCount = (sql: string): Count | undefined => {
	const match = (scalar.exec(sql) ?? grouped.exec(sql) ?? bucketed.exec(sql))?.groups
	const service = match?.service ?? match?.services
	if (match?.predicate === undefined || service === undefined) return undefined
	return {
		predicate: match.predicate,
		tail: match.tail ?? "",
		service,
		key: match.key,
		samples: match.samples !== undefined,
	}
}

const combinedSql = (batch: Arr.NonEmptyReadonlyArray<Count>) => {
	const services = Arr.join(Arr.dedupe(Arr.map(batch, (item) => item.service)), ", ")
	const from = `FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName IN (${services})`
	if (batch[0].key === undefined) {
		// Push an identical suffix down once so ClickHouse can filter before
		// evaluating each service count. Only lift entire parsed AND clauses.
		const tail = Arr.every(batch, (item) => item.tail === batch[0].tail) ? batch[0].tail : ""
		const counts = Arr.join(
			Arr.map(
				batch,
				({ predicate, service }, index) =>
					`('${index}', countIf(${tail ? `ServiceName IN (${service})` : predicate}))`,
			),
			", ",
		)
		return `SELECT entry.1 AS \`group\`, entry.2 AS value FROM (
SELECT arrayJoin([${counts}]) AS entry
${from}${tail})`
	}
	// A row can match multiple rules. Emit one key per match, with a single
	// digit identifying its rule so identical group labels remain independent.
	const keys = Arr.join(
		Arr.map(batch, ({ predicate, key }, index) => `if(${predicate}, concat('${index}', ${key}), '')`),
		", ",
	)
	const anyMatch = Arr.join(
		Arr.map(batch, ({ predicate }) => `(${predicate})`),
		" OR ",
	)
	return `SELECT arrayJoin(arrayFilter(x -> x != '', [${keys}])) AS \`group\`, count() AS value${batch[0].samples ? ", count() AS samples" : ""}
${from} AND (${anyMatch}) GROUP BY \`group\``
}

const observationsFor = (
	results: ReadonlyArray<GroupedAlertObservation>,
	index: number,
	isGrouped: boolean,
) => {
	// An empty array signals fallback. A successful empty GROUP BY instead
	// returns the engine's no-data observation, including when a peer had data.
	if (results.length === 0) return undefined
	const slot = String(index)
	const matches: Array<GroupedAlertObservation> = []
	for (const obs of results) {
		if (!Str.startsWith(slot)(obs.groupKey)) continue
		if (!obs.hasData || obs.value === null) return undefined
		if (!isGrouped) {
			if (obs.groupKey !== slot || obs.sampleCount !== 1) return undefined
			return [{ ...obs, groupKey: ENGINE_UNGROUPED_GROUP_KEY }]
		}
		const groupKey = Str.slice(1)(obs.groupKey)
		matches.push({ ...obs, groupKey })
	}
	if (!isGrouped) return undefined
	return matches.length > 0
		? matches
		: [{ groupKey: ENGINE_UNGROUPED_GROUP_KEY, value: null, sampleCount: 0, hasData: false }]
}

/** Prepare lazy reads for one successfully claimed chunk. No result or in-flight
 * work survives the chunk. A zero count is a real sample even for an empty table,
 * so emit one slot per rule instead of grouping the input logs by service. */
export const batchLogCounts = Effect.fnUntraced(function* (
	rows: ReadonlyArray<CountRule>,
	endMs: number,
	queryEngine: Pick<QueryEngineServiceApi, "evaluate">,
) {
	const reads = new Map<CountRule, LogCountRead>()
	const candidates = Arr.flatMap(rows, (row) => {
		const sql = row.rawQuerySql
		if (row.signalType !== "raw_query" || sql === null || sql.length > MAX_COUNT_SQL_LENGTH) return []
		const count = parseCount(Str.trim(sql))
		if (count === undefined || rawSqlIssue(sql, { workload: "alert" }) !== null) return []
		return [{ row, ...count, intervalMinutes: alertRuleIntervalMinutes(row) }]
	})
	const groups = Arr.groupBy(candidates, ({ row, intervalMinutes, key, samples }) =>
		canonicalJSON([
			row.orgId,
			row.windowMinutes,
			intervalMinutes,
			key === "ServiceName" ? "service" : key === undefined ? "scalar" : "attributes",
			samples,
		]),
	)
	const batches = Arr.flatMap(Rec.values(groups), (group) => Arr.chunksOf(group, MAX_COUNTS))
	yield* Effect.forEach(
		batches,
		Effect.fnUntraced(function* (batch) {
			if (batch.length < 2) return
			const first = batch[0]
			const { orgId, windowMinutes } = first.row
			const sql = combinedSql(batch)
			// Run through the normal raw SQL validator, tenant route and interval limits.
			// A backend rejecting the combined shape falls back to the original reads.
			// A combined read hitting its budget says nothing about individual rules.
			// Only their own failures can count toward a scheduler slowdown.
			const fallback = (reason: string) =>
				Effect.as(Effect.annotateCurrentSpan("maple.alert.log_count_fallback", reason), [])
			const read = yield* Effect.cached(
				Effect.suspend(() =>
					queryEngine.evaluate(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), {
						startTime: formatWarehouseDateTime(
							Num.subtract(endMs, Num.multiply(windowMinutes, 60_000)),
						),
						endTime: formatWarehouseDateTime(endMs),
						source: {
							kind: "raw_sql",
							sql,
							windowMinutes,
							intervalMinutes: first.intervalMinutes,
						},
						reducer: "identity",
						sampleCountStrategy: null,
					}),
				).pipe(
					Effect.flatMap((results) => {
						if (first.key === undefined) return Effect.succeed(results)
						const only = results[0]
						if (
							results.length === 1 &&
							only?.groupKey === ENGINE_UNGROUPED_GROUP_KEY &&
							!only.hasData &&
							only.sampleCount === 0
						)
							return Effect.succeed(results)
						// Only a valid result can establish the absence of a peer group.
						return results.length > 0 &&
							Arr.every(
								results,
								(obs) =>
									obs.hasData &&
									obs.value !== null &&
									obs.groupKey.length > 1 &&
									/^[0-7]/.test(obs.groupKey) &&
									Number(Str.slice(0, 1)(obs.groupKey)) < batch.length,
							)
							? Effect.succeed(results)
							: fallback("invalid_result")
					}),
					Effect.catchTags({
						"@maple/http/errors/QueryEngineValidationError": () => fallback("validation"),
						"@maple/http/errors/WarehouseInvalidSqlError": () => fallback("invalid_sql"),
						"@maple/http/errors/WarehouseMalformedQueryError": () => fallback("malformed_sql"),
						// The engine's 30s cap can win the race with a long query's client
						// timeout. The scheduler still bounds the entire evaluation.
						"@maple/http/errors/QueryEngineTimeoutError": () => fallback("engine_timeout"),
						// Only the executor's own deadline qualifies. A generic warehouse
						// failure must not fan out into a retry for every rule.
						"@maple/http/errors/WarehouseQueryError": (error) =>
							Cause.isTimeoutError(error.cause)
								? fallback("client_timeout")
								: Effect.fail(error),
						"@maple/http/errors/WarehouseQuotaExceededError": (error) =>
							isQueryLimitFailure(evaluationErrorKind(error))
								? fallback(error.setting)
								: Effect.fail(error),
					}),
					Effect.withSpan("AlertsService.readLogCounts", {
						attributes: {
							"maple.alert.log_count_batch_size": batch.length,
							"maple.alert.log_count_grouped": first.key !== undefined,
						},
					}),
				),
			)
			for (const [index, item] of batch.entries()) {
				reads.set(
					item.row,
					Effect.map(read, (results) => observationsFor(results, index, item.key !== undefined)),
				)
			}
		}),
		{ discard: true },
	)
	return reads
})
