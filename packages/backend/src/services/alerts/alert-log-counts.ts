import { rawSqlIssue } from "@maple/domain/raw-sql"
import {
	alertRuleIntervalMinutes,
	canonicalJSON,
	ENGINE_UNGROUPED_GROUP_KEY,
	formatWarehouseDateTime,
} from "@maple/query-engine"
import type { GroupedAlertObservation, QueryEngineEvaluationError } from "@maple/query-engine/runtime"
import { Array as Arr, Effect, Number as Num, Record as Rec, String as Str } from "effect"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import type { QueryEngineServiceApi } from "@maple/backend/services/warehouse/QueryEngineService"
import type { StoredAlertRuleRow } from "./AlertRuleModel"

// Only this complete grammar can be lifted from WHERE into countIf. In particular
// no escapes, comments, aliases, OR, subqueries, or functions in the predicate.
// Keep identifiers and macros case-sensitive. Unrecognized queries run unchanged.
const literal = String.raw`'[^'\\\r\n]*'`
const field = String.raw`(?:Body|SeverityText|(?:LogAttributes|ResourceAttributes)\[${literal}\])`
const comparison = String.raw`(?:(?:=|!=|\bLIKE\b)\s*${literal}|\b(?:NOT\s+)?IN\b\s*\(\s*${literal}(?:\s*,\s*${literal})*\s*\))`
const filter = String.raw`(?:${field}\s*${comparison}|SeverityNumber\s*>=\s*\d{1,3})`
const SCALAR_LOG_COUNT = new RegExp(
	String.raw`^SELECT\s+count\(\)\s+AS\s+value\s+FROM\s+logs\s+WHERE\s+\$__orgFilter\s+AND\s+\$__timeFilter\(Timestamp\)\s+AND\s+(ServiceName\s*=\s*(${literal})(?:\s+AND\s+${filter})*)$`,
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
export type LogCountRead = Effect.Effect<GroupedAlertObservation | undefined, QueryEngineEvaluationError>

// Bound both the number of predicates evaluated per log and the resulting SQL.
const MAX_COUNTS = 8
const MAX_COUNT_SQL_LENGTH = 2_000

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
		const match = SCALAR_LOG_COUNT.exec(Str.trim(sql))
		if (!match?.[1] || !match[2] || rawSqlIssue(sql, { workload: "alert" }) !== null) return []
		return [
			{ row, predicate: match[1], service: match[2], intervalMinutes: alertRuleIntervalMinutes(row) },
		]
	})
	const groups = Arr.groupBy(candidates, ({ row, intervalMinutes }) =>
		canonicalJSON([row.orgId, row.windowMinutes, intervalMinutes]),
	)
	const batches = Arr.flatMap(Rec.values(groups), (group) => Arr.chunksOf(group, MAX_COUNTS))
	yield* Effect.forEach(
		batches,
		Effect.fnUntraced(function* (batch) {
			if (batch.length < 2) return
			const first = batch[0]
			const { orgId, windowMinutes } = first.row
			const services = Arr.join(Arr.dedupe(Arr.map(batch, (item) => item.service)), ", ")
			const counts = Arr.join(
				Arr.map(batch, ({ predicate }, index) => `('${index}', countIf(${predicate}))`),
				", ",
			)
			const sql = `SELECT entry.1 AS \`group\`, entry.2 AS value FROM (
SELECT arrayJoin([${counts}]) AS entry
FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName IN (${services}))`
			// Run through the normal raw SQL validator, tenant route and interval limits.
			// A backend rejecting the combined shape falls back to the original reads.
			// Never fan out on an outage, timeout, auth failure or quota error.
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
					Effect.withSpan("AlertsService.readLogCounts", {
						attributes: { "maple.alert.log_count_batch_size": batch.length },
					}),
					Effect.catchTags({
						"@maple/http/errors/QueryEngineValidationError": () => Effect.succeed([]),
						"@maple/http/errors/WarehouseInvalidSqlError": () => Effect.succeed([]),
						"@maple/http/errors/WarehouseMalformedQueryError": () => Effect.succeed([]),
					}),
				),
			)
			for (const [index, item] of batch.entries()) {
				reads.set(
					item.row,
					Effect.map(read, (results) => {
						for (const obs of results) {
							if (
								obs.groupKey === String(index) &&
								obs.hasData &&
								obs.sampleCount === 1 &&
								obs.value !== null
							) {
								return { ...obs, groupKey: ENGINE_UNGROUPED_GROUP_KEY }
							}
						}
						return undefined
					}),
				)
			}
		}),
		{ discard: true },
	)
	return reads
})
