import type { ProbeComparison } from "@maple/domain/http/probes"
import {
	type ColumnAccessor,
	from,
	fromQuery,
	inSubquery,
	param,
	string,
	uint8,
	uint64,
} from "@maple-dev/effect-orm/clickhouse"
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

function deploymentWindow($: ColumnAccessor<typeof traces.columns>, opts: Delivery) {
	return [
		$.OrgId.eq(orgIdParam),
		$.Timestamp.gte(param.dateTime("startTime")),
		$.Timestamp.lte(param.dateTime("endTime")),
		$.ServiceName.eq(opts.service),
		deploymentEnvExpr($.ResourceAttributes).eq(opts.environment),
	]
}

// Read roots only for captured traces, and count all operations before accepting
// a root. One ambiguous trace must not discard evidence from other requests.
function captureRoots(opts: Delivery) {
	const ids = from(traces)
		.select(($) => ({ id: $.TraceId }))
		.where(($) => [
			...deploymentWindow($, opts),
			CH.when(opts.span_name, (name: string) => $.SpanName.eq(name)),
			CH.rawCond(`arrayExists(${matchingEvents(opts)})`),
		])
	return from(traces)
		.select(($) => ({
			id: $.TraceId,
			root_span_id: CH.any_($.SpanId),
			operation: CH.any_($.SpanName),
			root_status: CH.any_($.StatusCode),
			root_duration_ms: CH.any_($.Duration).div(1000000),
		}))
		.where(($) => [...deploymentWindow($, opts), $.ParentSpanId.eq(""), inSubquery($.TraceId, ids)])
		.groupBy("id")
		.having(() => [CH.count().eq(1)])
}

export function probeDeliveryQuery(opts: Delivery) {
	return from(traces)
		.select(($) => ({ trace_id: $.TraceId, span_id: $.SpanId }))
		.where(($) => [
			...deploymentWindow($, opts),
			CH.when(opts.span_name, (name: string) => $.SpanName.eq(name)),
			CH.rawCond(`arrayExists(${matchingEvents(opts)})`),
			CH.when(opts.root_operation, (operation: string) =>
				inSubquery(
					$.TraceId,
					fromQuery(captureRoots(opts), "roots")
						.select((root) => ({ id: root.id }))
						.where((root) => [root.operation.eq(operation)]),
				),
			),
		])
		.limit(1)
		.format("JSON")
}

// Mirror probeOutcome. An unclassified event still proves delivery but cannot
// provide either side of a comparison.
function outcomeSql(comparison: ProbeComparison) {
	const valid = "root_status IN ('Ok', 'Unset')"
	if (comparison.kind === "error") return `multiIf(root_status = 'Error', 2, ${valid}, 1, 0)`
	const threshold = compile(CH.toFragment(CH.lit(comparison.threshold_ms)))
	return `multiIf(NOT (${valid}), 0, root_duration_ms >= ${threshold}, 2, 1)`
}

export function probeSamplesQuery(opts: Delivery, comparison: ProbeComparison) {
	const matches = matchingEvents(opts)
	const argument = `EventsAttributes[arrayFirstIndex(${matches})][${literal(`maple.probe.arg.${opts.parameter}`)}]`
	const captures = from(traces)
		.select(($) => ({
			trace_id: $.TraceId,
			span_id: CH.any_($.SpanId),
			captured: CH.any_(CH.rawExpr(argument, string)),
		}))
		.where(($) => [
			...deploymentWindow($, opts),
			CH.when(opts.span_name, (name: string) => $.SpanName.eq(name)),
			CH.rawCond(`arrayExists(${matches})`),
		])
		// Count every matching invocation, including retries on sibling spans.
		// The selected span and argument are unique only after this check.
		.groupBy("trace_id")
		.having(() => [CH.rawCond(`sum(arrayCount(${matches})) = 1`)])
	// A manual activation can prove delivery even if its root has not arrived.
	const candidates = fromQuery(captures, "events")
		.leftJoinQuery(captureRoots(opts), "roots", (event, root) => event.trace_id.eq(root.id))
		.select(($) => ({
			trace_id: $.trace_id,
			span_id: $.span_id,
			captured: $.captured,
			root_span_id: CH.coalesce($.roots.root_span_id, CH.lit("")),
			operation: CH.coalesce($.roots.operation, CH.lit("")),
			root_status: CH.coalesce($.roots.root_status, CH.lit("")),
			root_duration_ms: CH.coalesce($.roots.root_duration_ms, CH.lit(0)),
			outcome: CH.rawExpr(outcomeSql(comparison), uint8),
		}))
		.where(($) => [CH.when(opts.root_operation, (name: string) => $.roots.operation.eq(name))])

	// Prefer a complete operation, then take its first span per outcome. Never
	// use the argument to select a pair. Bound the result only after ranking.
	const chosen = fromQuery(candidates, "candidates")
		.select(($) => ({
			trace_id: $.trace_id,
			span_id: $.span_id,
			captured: $.captured,
			root_span_id: $.root_span_id,
			operation: $.operation,
			root_status: $.root_status,
			root_duration_ms: $.root_duration_ms,
			outcome: $.outcome,
			sides: CH.rawExpr(
				"uniqExactIf(outcome, outcome > 0 AND operation != '') OVER (PARTITION BY operation)",
				uint64,
			),
			position: CH.rawExpr(
				"row_number() OVER (PARTITION BY operation, outcome ORDER BY trace_id, span_id)",
				uint64,
			),
		}))
		.orderBy(["sides", "desc"], ["operation", "asc"], ["position", "asc"], ["outcome", "desc"])
		.limit(2)
	return fromQuery(chosen, "chosen")
		.select(($) => ({
			trace_id: $.trace_id,
			span_id: $.span_id,
			argument_group: CH.rawExpr("toString(dense_rank() OVER (ORDER BY captured))", string),
			root_span_id: $.root_span_id,
			operation: $.operation,
			root_status: $.root_status,
			root_duration_ms: $.root_duration_ms,
		}))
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
