// Smart alert context
//
// What a Maple AI Alerts notification adds to the detector's one number: the measured signal
// minute by minute, and which operations or database queries moved it. Both read one service's raw
// production spans over about half an hour, bucketed by the minute a span ENDED in, because that
// is how the detector counts (`shadow-queries.ts` in backend-core).

import { Match, Schema } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { from, param, sql, type ColumnAccessor } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { DB_QUERY_PUBLIC_LABEL_SQL, DB_SYSTEM_RAW_ATTR_SQL } from "@maple/domain/tinybird/db-query-shape-sql"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import type { TraceEnvironmentSource } from "../../capabilities"
import { CHNumber } from "../schema"
import { DateTimeUtcFromWarehouse } from "../../datetime"
import { orgIdParam, utcSecondsParam } from "../tables"
import { displaySpanName } from "./service-operations"

type Span = ColumnAccessor<typeof Datasources.traces.columns>

/** The route or operation the detector blamed, as the ClickHouse `cityHash64` of its name. */
export interface SmartAlertTarget {
	readonly kind: "route" | "operation"
	/** Decimal digits: a 64-bit hash does not fit a JavaScript number. */
	readonly hash: string
}

export interface SmartAlertContextOpts {
	/**
	 * `database` measures the service's database calls, `requests` the requests it served, and
	 * `operations` every span, for a target that is a step inside a request.
	 */
	readonly subject: "database" | "requests" | "operations"
	/** `http` counts 5xx answers as failures, `span` counts spans with an Error status. */
	readonly failures: "http" | "span"
	readonly environment: TraceEnvironmentSource
	readonly target?: SmartAlertTarget | undefined
}

/** The only environment the detector scores. */
const ENVIRONMENT = "production"
/** The longest span the detector counts, and so how far before the window one may have started. */
const LONGEST_SPAN_SECONDS = 3600
const LONGEST_SPAN_NS = 3_600_000_000_000

const finishedAt = ($: Span) =>
	sql(T.dateTime)`toDateTime(${$.Timestamp} + toIntervalNanosecond(${$.Duration}))`
const isDatabaseCall = ($: Span) =>
	$.SpanKind.eq("Client").and(CH.rawExpr(DB_SYSTEM_RAW_ATTR_SQL, T.string).neq(""))
const isRequest = ($: Span) => $.SpanKind.in_("Server", "Consumer").or($.ParentSpanId.eq(""))
const httpStatus = CH.rawExpr(
	"toUInt16OrZero(coalesce(nullIf(SpanAttributes['http.response.status_code'], ''), SpanAttributes['http.status_code']))",
	T.uint16,
)

const isTarget = (target: SmartAlertTarget) =>
	CH.toString_(
		CH.rawExpr(
			Match.value(target.kind).pipe(
				Match.when("route", () => "cityHash64(SpanAttributes['http.route'])"),
				Match.when("operation", () => "cityHash64(SpanName)"),
				Match.exhaustive,
			),
			T.uint64,
		),
	).eq(target.hash)

const isFailure = ($: Span, failures: SmartAlertContextOpts["failures"]) =>
	failures === "http" ? httpStatus.gte(500).and(httpStatus.lte(599)) : $.StatusCode.eq("Error")

const scoped = ($: Span, environment: TraceEnvironmentSource) => [
	$.OrgId.eq(orgIdParam),
	$.ServiceName.eq(param.string("serviceName")),
	$.Timestamp.gte(
		sql(T.dateTime)`${utcSecondsParam("startTime")} - toIntervalSecond(${CH.lit(LONGEST_SPAN_SECONDS)})`,
	),
	$.Timestamp.lt(utcSecondsParam("endTime")),
	$.Duration.lte(LONGEST_SPAN_NS),
	finishedAt($).gte(utcSecondsParam("startTime")),
	finishedAt($).lt(utcSecondsParam("endTime")),
	(environment === "column" ? $.DeploymentEnv : deploymentEnvExpr($.ResourceAttributes)).eq(ENVIRONMENT),
]

const p90Ms = ($: Span, condition: CH.Condition) =>
	sql(T.float64)`ifNotFinite(quantileExactInclusiveIf(0.9)(${$.Duration}, ${condition}), 0) / 1000000`

/** What the detector counts routes and 5xx answers over: requests nothing traced called. */
const isHttpEntry = ($: Span) => $.SpanKind.eq("Server").and($.ParentSpanId.eq(""))

/** The spans the detector's number is about, before narrowing to its target. */
const population = ($: Span, opts: SmartAlertContextOpts) =>
	opts.subject === "database"
		? isDatabaseCall($)
		: opts.subject === "operations"
			? $.SpanName.neq("")
			: opts.failures === "http" || opts.target?.kind === "route"
				? isHttpEntry($)
				: isRequest($)

/** The spans the detector's number was measured over. */
const measured = ($: Span, opts: SmartAlertContextOpts) => {
	const subject = population($, opts)
	return opts.target === undefined ? subject : subject.and(isTarget(opts.target))
}

export const smartAlertSeriesRowSchema = Schema.Struct({
	minute: DateTimeUtcFromWarehouse,
	calls: CHNumber,
	failures: CHNumber,
	p90Ms: CHNumber,
	requests: CHNumber,
	requestFailures: CHNumber,
	requestP90Ms: CHNumber,
})

/** The measured signal and the service's own requests, one row per minute that had either. */
export function smartAlertSeriesQuery(opts: SmartAlertContextOpts) {
	return from(Datasources.traces)
		.select(($) => {
			const signal = measured($, opts)
			const request = isRequest($)
			const failed = isFailure($, opts.failures)
			// Beside a failing step, a request that answers 5xx failed too, whatever its span says.
			const requestFailed = opts.subject === "operations" ? failed.or(isFailure($, "http")) : failed
			return {
				minute: CH.toStartOfMinute(finishedAt($)),
				calls: CH.countIf(signal),
				failures: CH.countIf(signal.and(failed)),
				p90Ms: p90Ms($, signal),
				requests: CH.countIf(request),
				requestFailures: CH.countIf(request.and(requestFailed)),
				requestP90Ms: p90Ms($, request),
			}
		})
		.where(($) => [
			...scoped($, opts.environment),
			opts.subject === "requests" ? isRequest($) : measured($, opts).or(isRequest($)),
		])
		.groupBy("minute")
		.orderBy(["minute", "asc"])
		.limit(120)
		.format("JSON")
}

/**
 * A step by its raw name, or its route: without a route the display name holds the path, and with
 * it a customer's values. The target keeps the name the detector measured.
 */
const operationName = ($: Span, target: SmartAlertTarget | undefined) => {
	const shown = sql(
		T.string,
	)`if(${$.SpanAttributes.get("http.route")} != '', ${displaySpanName($)}, ${$.SpanName})`
	return target === undefined ? shown : sql(T.string)`if(${isTarget(target)}, ${$.SpanName}, ${shown})`
}

export const smartAlertContributorsRowSchema = Schema.Struct({
	name: Schema.String,
	/** 1 when it is the detector's target. */
	blamed: CHNumber,
	calls: CHNumber,
	failures: CHNumber,
	slowCalls: CHNumber,
	p90Ms: CHNumber,
	usualP90Ms: CHNumber,
	usualCalls: CHNumber,
})

export interface SmartAlertContributorsOpts extends SmartAlertContextOpts {
	/** `slow` ranks by calls over `slowMs`, `failing` by failures. */
	readonly rankBy: "slow" | "failing"
	readonly limit?: number | undefined
}

/**
 * The operations or database queries behind the number, over `[alertFrom, endTime)`, each with its
 * own p90 before that. Ranked by how many calls passed `slowMs` rather than by p90: one stray slow
 * call has the highest p90 and explains nothing. The blamed target always comes first, and stays
 * apart from other spans that are shown under its name.
 */
export function smartAlertContributorsQuery(opts: SmartAlertContributorsOpts) {
	const current = ($: Span) => finishedAt($).gte(utcSecondsParam("alertFrom"))
	const failures = ($: Span) => CH.countIf(current($).and(isFailure($, opts.failures)))
	const slowCalls = ($: Span) =>
		CH.countIf(current($).and($.Duration.gt(CH.toInt64(param.float("slowNs")))))
	return from(Datasources.traces)
		.select(($) => {
			const usual = finishedAt($).lt(utcSecondsParam("alertFrom"))
			return {
				name:
					opts.subject === "database"
						? CH.rawExpr(DB_QUERY_PUBLIC_LABEL_SQL, T.string)
						: opts.subject === "operations"
							? operationName($, opts.target)
							: displaySpanName($),
				blamed: opts.target === undefined ? CH.lit(0) : sql(T.uint8)`${isTarget(opts.target)}`,
				calls: CH.countIf(current($)),
				failures: failures($),
				slowCalls: slowCalls($),
				p90Ms: p90Ms($, current($)),
				usualP90Ms: p90Ms($, usual),
				usualCalls: CH.countIf(usual),
			}
		})
		.where(($) => [...scoped($, opts.environment), population($, opts)])
		.groupBy("name", "blamed")
		.having(($) => [(opts.rankBy === "slow" ? slowCalls($) : failures($)).gt(0)])
		.orderBy(
			["blamed", "desc"],
			[opts.rankBy === "slow" ? "slowCalls" : "failures", "desc"],
			["p90Ms", "desc"],
		)
		.limit(opts.limit ?? 3)
		.format("JSON")
}
