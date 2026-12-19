import { from, param, string } from "@maple-dev/effect-orm/clickhouse"
import * as CH from "@maple-dev/effect-orm/expr"
import { compile } from "@maple-dev/effect-orm/sql"
import { traces } from "@maple/domain/tinybird/datasources"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { orgIdParam } from "../tables"

const literal = (value: string) => compile(CH.toFragment(CH.lit(value)))

interface Delivery {
	readonly service: string
	readonly environment: string
	readonly revision: number
	readonly target: string
	readonly parameter: string
	readonly start: number
	readonly end: number
	readonly span_name?: string
	readonly root_operation?: string
}

function matchingEvents(opts: Delivery) {
	// Indexing by name tolerates partial arrays on old spans. Missing attributes fail closed.
	return `i ->
		EventsName[i] = 'maple.probe'
		AND EventsAttributes[i]['maple.probe.target'] = ${literal(opts.target)}
		AND EventsAttributes[i]['maple.probe.revision'] = ${literal(String(opts.revision))}
		AND mapContains(EventsAttributes[i], ${literal(`maple.probe.arg.${opts.parameter}`)})
		AND mapContains(EventsAttributes[i], 'maple.probe.duration_ms')
		AND toUnixTimestamp64Milli(EventsTimestamp[i]) >= ${compile(CH.toFragment(CH.lit(opts.start)))}
		AND toUnixTimestamp64Milli(EventsTimestamp[i]) < ${compile(CH.toFragment(CH.lit(opts.end)))},
		arrayEnumerate(EventsName)`
}

export function probeDeliveryQuery(opts: Delivery) {
	const matches = CH.rawCond(`arrayExists(${matchingEvents(opts)})`)
	return from(traces)
		.select(($) => ({ trace_id: $.TraceId, span_id: $.SpanId }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.ServiceName.eq(opts.service),
			CH.when(opts.span_name, (name: string) => $.SpanName.eq(name)),
			deploymentEnvExpr($.ResourceAttributes).eq(opts.environment),
			matches,
		])
		.limit(opts.root_operation ? 100 : 1)
		.format("JSON")
}

// Compare exact stored strings inside ClickHouse. The rank has meaning only within
// this result set, and neither the rank nor the value is returned by verify_probe.
// Skip spans with multiple matching calls rather than attributing an arbitrary one.
export function probeSamplesQuery(opts: Delivery) {
	const matches = matchingEvents(opts)
	const argument = `EventsAttributes[arrayFirstIndex(${matches})][${literal(`maple.probe.arg.${opts.parameter}`)}]`
	return from(traces)
		.select(($) => ({
			trace_id: $.TraceId,
			span_id: $.SpanId,
			argument_group: CH.rawExpr(`toString(dense_rank() OVER (ORDER BY ${argument}))`, string),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.ServiceName.eq(opts.service),
			CH.when(opts.span_name, (name: string) => $.SpanName.eq(name)),
			deploymentEnvExpr($.ResourceAttributes).eq(opts.environment),
			CH.rawCond(`arrayCount(${matches}) = 1`),
		])
		.orderBy(["trace_id", "asc"], ["span_id", "asc"])
		.limit(100)
		.format("JSON")
}

// A successful child span can be part of a failed request. Only consider the
// request root from the same tenant, environment, service and time window.
export function probeRootsQuery(opts: Delivery, ids: ReadonlyArray<string>) {
	return from(traces)
		.select(($) => ({
			trace_id: $.TraceId,
			root_span_id: $.SpanId,
			operation: $.SpanName,
			root_status: $.StatusCode,
			root_duration_ms: $.Duration.div(1000000),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.ServiceName.eq(opts.service),
			deploymentEnvExpr($.ResourceAttributes).eq(opts.environment),
			$.ParentSpanId.eq(""),
			// Keep every operation so a second root cannot hide behind an operation filter.
			CH.inList($.TraceId, ids),
		])
		.limit(101)
		.format("JSON")
}

// Only cited traces and the candidate operation plus their roots. Never read
// argument values, span attributes or status messages to authorize a proposal.
export function probeBasisQuery(opts: {
	readonly service: string
	readonly environment: string
	readonly trace_id: string
	readonly reference_trace_id?: string
	readonly span_name: string
}) {
	const ids = opts.reference_trace_id ? [opts.trace_id, opts.reference_trace_id] : [opts.trace_id]
	// At most one root and one target per cited trace can qualify. Return
	// one extra row so decisionBlocker rejects any overflow without sorting.
	return from(traces)
		.select(($) => ({
			trace_id: $.TraceId,
			parent: $.ParentSpanId,
			operation: $.SpanName,
			status: $.StatusCode,
			duration_ms: $.Duration.div(1000000),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.ServiceName.eq(opts.service),
			deploymentEnvExpr($.ResourceAttributes).eq(opts.environment),
			CH.inList($.TraceId, ids),
			$.ParentSpanId.eq("").or($.SpanName.eq(opts.span_name)),
		])
		.limit(opts.reference_trace_id ? 5 : 3)
		.format("JSON")
}
