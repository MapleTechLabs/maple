// What the GenAI span index knows about a page of traces: the models they ran on and their
// tokens and cost. The trace list and `search_traces` read it for the ids they already hold.
//
// `ai_trace_index` holds GenAI spans only and is sorted `(OrgId, Timestamp, TraceId)`, so an org
// with no such spans has no granule to read here, and one with them reads the page's window of a
// table about ten thousand rows a day wide. Usage is netted exactly as Agent Sessions nets it
// (`ai-span-columns.ts`), so a trace costs the same in both lists.

import { Array as Arr, Number as Num, Record as Rec } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { from, fromQuery, param } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "../../datetime"
import { orgIdParam } from "../tables"
import { nettedReportersExpr, sessionLlmCalls, sessionUsageSum, traceUsageColumns } from "./ai-span-columns"

/** Distinct models kept per trace: a list cell shows one name or a count. */
export const TRACE_GENAI_MAX_NAMES = 20

export interface TraceGenAiMeasuresOpts {
	/** The traces of one page. Never empty: an empty page has nothing to read. */
	readonly traceIds: ReadonlyArray<string>
}

export interface TraceGenAiMeasuresOutput {
	readonly traceId: string
	readonly models: ReadonlyArray<string>
	readonly llmCalls: number
	readonly inputTokens: number
	readonly outputTokens: number
	readonly totalTokens: number
	readonly cost: number
}

/**
 * Models, model calls, tokens and cost of each listed trace that holds a GenAI span, one row per
 * such trace: a trace with none returns no row. `startTime`/`endTime` bound the GenAI spans' start,
 * so the caller pads the page's own extent (`TRACE_WINDOW_PAD_HOURS`).
 *
 * `inputTokens` is the uncached prompt and `outputTokens` the visible completion; `totalTokens`
 * adds the cache and reasoning buckets. `cost` is USD as the instrumentation priced the calls,
 * 0 where nothing reported one: Maple holds no price table and prices nothing itself. It names
 * no column newer than migration 0035, so a store below 0086 answers it too.
 */
export function traceGenAiMeasuresQuery(opts: TraceGenAiMeasuresOpts) {
	const traces = from(Datasources.aiTraceIndex)
		.select(($) => ({
			traceId: $.TraceId,
			models: CH.groupUniqArrayIf(TRACE_GENAI_MAX_NAMES)($.Model, $.Model.neq("")),
			...traceUsageColumns($),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			CH.inList($.TraceId, opts.traceIds),
		])
		.groupBy("traceId")

	// Netted one level up and summed two, as the session page does: see `nettedReportersExpr`.
	const netted = fromQuery(traces, "genai_traces").select(($) => ({
		traceId: $.traceId,
		models: $.models,
		netted: nettedReportersExpr("usageReporters"),
	}))

	return fromQuery(netted, "netted_traces")
		.select(($) => ({
			traceId: $.traceId,
			models: $.models,
			llmCalls: sessionLlmCalls("netted"),
			inputTokens: sessionUsageSum("netted", "inputTokens"),
			outputTokens: sessionUsageSum("netted", "outputTokens"),
			totalTokens: sessionUsageSum("netted", "tokens"),
			cost: sessionUsageSum("netted", "cost"),
		}))
		.limit(opts.traceIds.length)
		.format("JSON")
}

/** What the GenAI span index knows about one trace that holds a GenAI span. */
export interface TraceGenAiMeasure {
	/** Models the trace's GenAI spans ran on, in no order. Empty when none named one. */
	readonly models: ReadonlyArray<string>
	/** Model calls, a call observed at several levels counted once. */
	readonly llmCalls: number
	/** Uncached prompt tokens. */
	readonly inputTokens: number
	/** Visible completion tokens. */
	readonly outputTokens: number
	/** Every bucket: input, output, cache read, cache write and reasoning. */
	readonly totalTokens: number
	/** USD as the instrumentation priced the calls; 0 where nothing reported a cost. */
	readonly cost: number
}

/** How far outside a page's extent its GenAI spans are read, each side: the trace-id pad. */
const TRACE_GENAI_PAD_MS = 3_600_000

/** A page's extent padded an hour each side: a model call can start after the root span ended. */
export const paddedGenAiWindow = (range: {
	readonly startTime: string
	readonly endTime: string
}): { readonly startTime: string; readonly endTime: string } => ({
	startTime: formatWarehouseDateTime(
		Num.subtract(parseWarehouseDateTime(range.startTime), TRACE_GENAI_PAD_MS),
	),
	endTime: formatWarehouseDateTime(Num.sum(parseWarehouseDateTime(range.endTime), TRACE_GENAI_PAD_MS)),
})

/** The rows keyed by trace id: a trace with no GenAI span has no entry. */
export const toTraceGenAiMeasures = (
	rows: ReadonlyArray<TraceGenAiMeasuresOutput>,
): Record<string, TraceGenAiMeasure> =>
	Rec.fromEntries(
		Arr.map(rows, (row): readonly [string, TraceGenAiMeasure] => [
			row.traceId,
			{
				models: Arr.map(row.models, String),
				llmCalls: Number(row.llmCalls),
				inputTokens: Number(row.inputTokens),
				outputTokens: Number(row.outputTokens),
				totalTokens: Number(row.totalTokens),
				cost: Number(row.cost),
			},
		]),
	)
