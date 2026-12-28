import { MAX_RAW_SQL_RESULT_BYTES, MAX_RAW_SQL_RESULT_ROWS } from "@maple/domain/raw-sql"
import { Effect, Option, Ref, Schema, Array as Arr } from "effect"
import type { TenantContext } from "@maple/domain/http"
import { recordRawSqlAudit, type RawSqlAuditResult } from "../audit/audit-access"
import type { WarehouseQueryServiceApi } from "./WarehouseQueryService"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { from, fromQuery, sql } from "@maple-dev/effect-orm/clickhouse"
import * as CH from "@maple-dev/effect-orm/expr"
import { TRACE_BUCKET_FN, traces } from "@maple/domain/tinybird/datasources"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { orgIdParam, utcSecondsParam } from "@maple/query-engine/ch/tables"
import { CHNumber } from "@maple/query-engine/ch/schema"
import {
	traceEnvironmentSource,
	type EnvironmentSource,
	type WarehouseCapabilities,
} from "@maple/query-engine"

type Span = T.ColumnAccessor<typeof traces.columns>
const start = sql(T.dateTime)`toDateTime(${utcSecondsParam("startTime")})`
const end = sql(T.dateTime)`toDateTime(${utcSecondsParam("endTime")})`
const finish = ($: Span) => sql(T.int64)`toUnixTimestamp64Nano(${$.Timestamp}) + toInt64(${$.Duration})`
const minute = ($: Span) => sql(T.int64)`intDiv(${finish($)}, 60000000000) * 60`
const bucket = ($: Span) => CH.compileTypedFnCall(TRACE_BUCKET_FN, T.dateTime.schema, $.Timestamp)
/** The worker reading these rows, in Maple's own org: scored, its slow rounds would alert on themselves. */
const WORKER_SERVICE = "maple-smart-alerts"
const completion = ($: Span) => [
	$.OrgId.eq(orgIdParam),
	$.ServiceName.neq(WORKER_SERVICE),
	$.Timestamp.gte(sql(T.dateTime)`${start} - INTERVAL 3600 SECOND`),
	$.Timestamp.lt(end),
	$.Duration.lte(3600000000000),
	finish($).gte(sql(T.int64)`toInt64(toUnixTimestamp(${start})) * 1000000000`),
]
// Scan narrow columns to identify old sort-key buckets before reading attributes.
// The exact finish predicate still applies to every span in each selected bucket.
const older = from(traces)
	.where(($) => [...completion($), $.Timestamp.lt(start)])
	.select(($) => ({ svc: $.ServiceName, bucket: bucket($) }))
	.distinct()
// The worker consumes positional tuples. Decode 64-bit counts from either
// ClickHouse JSON representation, and keep opaque hashes as strings.
const S = Schema.String
const N = CHNumber
const traceRow = T.custom(
	"Tuple(Int64,String,UInt8,String,UInt64,UInt64,Float64,UInt64,UInt64,Int64,String)",
	Schema.Tuple([N, S, N, S, N, N, N, N, N, N, S]),
)
const contextRow = T.custom(
	"Tuple(Int64,String,String,String,String,UInt64,UInt64,UInt64,UInt64,UInt64,Float64,Float64,UInt64,UInt64,UInt64)",
	Schema.Tuple([N, S, S, S, S, N, N, N, N, N, N, N, N, N, N]),
)
const item = T.custom("Tuple(String,UInt8,UInt64,String)", Schema.Tuple([S, N, N, S]))
const op = T.custom("Tuple(String,String,String)", Schema.Tuple([S, S, S]))

/** Both reads, over spans whose environment is read by `environment`. */
const shadowQueries = (environment: ($: Span) => CH.Expr<string>) => {
	const scoped = from(traces).where(($) => [
		...completion($),
		$.Timestamp.gte(start).or(
			T.subqueryCond(
				older,
				(q) => `(traces.ServiceName, ${TRACE_BUCKET_FN}(traces.Timestamp)) IN (${q})`,
			),
		),
		environment($).eq("production"),
	])

	// The join holds every span of the window; hashed ids take about half the memory of text ones.
	// DISTINCT ON keeps one parent per span even after duplicate ingestion. Parents can finish later;
	// only the child owns the completion minute.
	const parents = scoped
		.select(($) => ({
			sid: sql(T.uint64)`cityHash64(${$.TraceId}, ${$.SpanId})`,
			svc: $.ServiceName,
			code: $.StatusCode,
		}))
		.distinctOn("sid")
	const children = scoped
		.where(($) => [finish($).lt(sql(T.int64)`toInt64(toUnixTimestamp(${end})) * 1000000000`)])
		.select(($) => ({
			ts: minute($),
			tid: sql(T.uint64)`cityHash64(${$.TraceId})`,
			parent: sql(T.uint64)`if(${$.ParentSpanId} = '', 0, cityHash64(${$.TraceId}, ${$.ParentSpanId}))`,
			svc: $.ServiceName,
			ns: $.Duration,
			code: $.StatusCode,
			opKey: sql(T.uint64)`cityHash64(${$.SpanName})`,
		}))
	const linked = fromQuery(children, "c")
		.leftJoinQuery(parents, "p", (c, p) => c.parent.eq(p.sid))
		.select(($) => ({
			ts: $.ts,
			tid: $.tid,
			ns: $.ns,
			code: $.code,
			callee: $.svc,
			opKey: $.opKey,
			caller: sql(T.string)`ifNull(${$.p.svc}, '')`,
			parentCode: sql(T.string)`ifNull(${$.p.code}, '')`,
			entry: sql(
				T.uint8,
			)`toUInt8(${$.parent} = 0 OR (ifNull(${$.p.sid}, 0) != 0 AND ${$.svc} != ${$.p.svc}))`,
		}))
	const expanded = fromQuery(linked, "links").select(($) => ({
		ts: $.ts,
		tid: $.tid,
		ns: $.ns,
		code: $.code,
		parentCode: $.parentCode,
		item: sql(
			item,
		)`arrayJoin(arrayConcat([(${$.callee},${$.entry},toUInt64(0),''),(${$.callee},${$.entry},${$.opKey},'')],
 if(${$.entry} AND ${$.caller} != '' AND ${$.caller} != ${$.callee},[(${$.caller},toUInt8(2),${$.opKey},${$.callee})],[])))`,
	}))
	const traceGroups = fromQuery(expanded, "e")
		.select(($) => ({
			ts: $.ts,
			service: sql(T.string)`${$.item}.1`,
			entry: sql(T.uint8)`${$.item}.2`,
			op: sql(T.uint64)`${$.item}.3`,
			peer: sql(T.string)`${$.item}.4`,
			n: CH.count(),
			nt: CH.uniqExact($.tid),
			latency: sql(T.float64)`quantileExactInclusive(0.9)(${$.ns}) / 1000000000`,
			known: CH.countIf($.code.in_("Ok", "Unset", "Error")),
			errors: CH.countIf($.code.eq("Error")),
			joint: sql(
				T.int64,
			)`if(countIf(${$.parentCode} IN ('Ok','Unset','Error')) = count(), toInt64(countIf(${$.parentCode} = 'Error' AND ${$.code} = 'Error')), -1)`,
		}))
		.groupBy("ts", "service", "entry", "op", "peer")
	const traceQuery = fromQuery(traceGroups, "g")
		.select(($) => ({
			shard: sql(T.uint8)`cityHash64(${$.ts},${$.service},${$.entry},${$.op}) % 80`,
			series: sql(
				T.array(traceRow),
			)`groupArray(tuple(${$.ts},${$.service},${$.entry},toString(${$.op}),${$.n},${$.nt},${$.latency},${$.known},${$.errors},${$.joint},${$.peer}))`,
		}))
		.groupBy("shard")
		.format("JSON")
	const observations = scoped
		.where(($) => [
			$.SpanKind.eq("Server")
				.and($.ParentSpanId.eq(""))
				.or(
					$.SpanKind.eq("Client").and(
						$.SpanAttributes.get("db.system.name")
							.neq("")
							.or($.SpanAttributes.get("db.system").neq("")),
					),
				),
			finish($).lt(sql(T.int64)`toInt64(toUnixTimestamp(${end})) * 1000000000`),
		])
		.select(($) => ({
			ts: minute($),
			svc: $.ServiceName,
			tid: $.TraceId,
			opname: $.SpanName,
			template: $.SpanAttributes.get("http.route"),
			ns: $.Duration,
			code: $.StatusCode,
			channel: sql(T.string)`if(${$.SpanKind} = 'Server','http','database')`,
			http: sql(
				T.uint16,
			)`toUInt16OrZero(coalesce(nullIf(${$.SpanAttributes.get("http.response.status_code")},''),${$.SpanAttributes.get("http.status_code")}))`,
		}))
	const contextGroups = fromQuery(observations, "obs")
		.select(($) => {
			const fail = sql(T.uint8)`if(${$.channel}='http',${$.http} BETWEEN 500 AND 599,${$.code}='Error')`
			const valid = sql(T.uint8)`${$.channel}='http' AND ${$.http} BETWEEN 100 AND 599`
			return {
				ts: $.ts,
				svc: $.svc,
				op: sql(op)`arrayJoin(arrayConcat([tuple(${$.channel},'','')],
 if(${valid} AND ${$.template}!='',[tuple('route','',toString(cityHash64(${$.template})))],[]),
 if(${valid},[tuple('op',if(${$.opname}='','',toString(cityHash64(${$.opname}))),if(${$.template}='','',toString(cityHash64(${$.template}))))],[])))`,
				n: CH.count(),
				nt: CH.uniqExact($.tid),
				f: sql(T.uint64)`countIf(${fail})`,
				r: sql(T.uint64)`countIf(${$.http} BETWEEN 400 AND 499)`,
				tail: CH.countIf($.ns.gte(1000000000)),
				slow: CH.countIf($.ns.gte(200000000)),
				p90: sql(T.float64)`quantileExactInclusive(0.9)(${$.ns})/1000000000`,
				peak: sql(T.float64)`max(${$.ns})/1000000000`,
				known: sql(
					T.uint64,
				)`countIf(if(${$.channel}='http',${$.http} BETWEEN 100 AND 599,${$.code} IN ('Ok','Unset','Error')))`,
				failed: sql(T.uint64)`uniqExactIf(${$.tid},${fail})`,
			}
		})
		.groupBy("ts", "svc", "op")
	const contextQuery = fromQuery(contextGroups, "g")
		.select(($) => ({
			shard: sql(T.uint8)`cityHash64(${$.ts},${$.svc},${$.op}.1,${$.op}.2,${$.op}.3)%80`,
			series: sql(
				T.array(contextRow),
			)`groupArray(tuple(${$.ts},${$.svc},${$.op}.1,${$.op}.2,${$.op}.3,${$.n},${$.nt},${$.f},${$.r},${$.tail},${$.p90},${$.peak},${$.slow},${$.known},${$.failed}))`,
		}))
		.groupBy("shard")
		.format("JSON")
	return { traceQuery, contextQuery }
}
const byEnvironmentSource = {
	column: shadowQueries(($) => $.DeploymentEnv),
	attribute: shadowQueries(($) => deploymentEnvExpr($.ResourceAttributes)),
}

export interface ShadowInput {
	readonly tenant: TenantContext
	readonly kind: "traces" | "context"
	readonly startTime: string
	readonly endTime: string
}

export const compileShadow = (
	{ tenant, startTime, endTime }: Omit<ShadowInput, "kind">,
	source: EnvironmentSource,
) => {
	const params = { orgId: tenant.orgId, startTime, endTime }
	const { traceQuery, contextQuery } = byEnvironmentSource[source]
	// Compilation is lazy. Only the requested channel is evaluated.
	return { traces: T.compile(traceQuery, params), context: T.compile(contextQuery, params) }
}

export const makeShadowRead = (warehouse: WarehouseQueryServiceApi) =>
	Effect.fn("SmartAlerts.read")(function* (input: ShadowInput) {
		// The statement is chosen once the warehouse is known, so the audit reads it from here.
		const statement = yield* Ref.make(Option.none<string>())
		const execute = <Row extends { readonly series: ReadonlyArray<unknown> }>(
			compile: (source: EnvironmentSource) => ReturnType<typeof T.compile<Row, string>>,
		) => {
			const context = "smart_alerts.shadow"
			const audit = (result: RawSqlAuditResult) =>
				Effect.flatMap(Ref.get(statement), (sql) =>
					recordRawSqlAudit({
						tenant: input.tenant,
						startTime: input.startTime,
						endTime: input.endTime,
						// Empty when the read failed before a statement was built.
						sql: Option.getOrElse(sql, () => ""),
						context,
						result,
					}),
				)
			const compiled = (capabilities: WarehouseCapabilities) =>
				compile(traceEnvironmentSource(capabilities)).pipe(
					Effect.tap(({ sql }) => Ref.set(statement, Option.some(sql))),
				)
			return warehouse
				.compiledQueryBounded(input.tenant, compiled, {
					// Memory grows with the spans in the window, and the worker cannot pass a minute it fails to
					// read: one of 2.5 million spans needs about 1 GB. Two threads keep the usual read cheap.
					profile: "aggregation",
					settings: { maxThreads: 2 },
					requireOrgCredentials: true,
					// A single shard can hold thousands of tuples. Bound bytes before decoding.
					responseLimits: { maxRows: MAX_RAW_SQL_RESULT_ROWS, maxBytes: MAX_RAW_SQL_RESULT_BYTES },
					context,
				})
				.pipe(
					Effect.tap((result) => audit({ _tag: "rows", rowCount: result.length })),
					Effect.tapError((error) =>
						audit(
							error._tag === "@maple/query-engine/execution/WarehouseResponseLimitError"
								? { _tag: "rejected", reason: error.message }
								: { _tag: "failed", error: error.message },
						),
					),
				)
		}
		const rows =
			input.kind === "traces"
				? yield* execute((source) => compileShadow(input, source).traces)
				: yield* execute((source) => compileShadow(input, source).context)
		return { rows: Arr.map(rows, ({ series }) => ({ series })) }
	})
