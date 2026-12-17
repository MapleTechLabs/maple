import { Array as Arr, Effect, Number as Num, Option } from "effect"
import {
	genAiModelLabel,
	traceGenAiMeasures,
	type TraceGenAiMeasure,
} from "@maple/query-engine/observability"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { formatNumber } from "./format"
import { withTenantExecutor } from "./query-warehouse"

// What a trace's GenAI spans add up to, for the rows of a trace list: the models they ran on,
// tokens and cost. Read from the GenAI span index for the page's ids, so a page with no GenAI
// trace costs one empty key seek.

type Measures = Readonly<Record<string, TraceGenAiMeasure>>
const NO_MEASURES: Measures = {}

/**
 * Models, tokens and cost of a page of trace rows, by trace id. Best effort: a store with no GenAI
 * index, or a role that may not read it, answers nothing and the rows then carry no `genAi`.
 */
export const traceGenAi = Effect.fn("McpTool.traceGenAi")(function* (
	traceIds: ReadonlyArray<string>,
	window: { readonly startTime: string; readonly endTime: string },
) {
	return yield* withTenantExecutor(traceGenAiMeasures({ traceIds, timeRange: window })).pipe(
		Effect.tapError((error) => Effect.annotateCurrentSpan("maple.ai.trace_genai_error", error._tag)),
		Effect.orElseSucceed(() => NO_MEASURES),
	)
})

/**
 * The window widened to where the rows start and end. A matched span is found by its start, so a
 * long one runs past the window, and its model calls with it.
 */
export const rowsExtent = (
	window: { readonly startTime: string; readonly endTime: string },
	rows: ReadonlyArray<{ readonly timestamp: string; readonly durationMs: number }>,
): { readonly startTime: string; readonly endTime: string } => {
	const starts = Arr.filter(
		Arr.map(rows, (row) => parseWarehouseDateTime(row.timestamp)),
		(ms) => !Number.isNaN(ms),
	)
	const ends = Arr.filter(
		Arr.map(rows, (row) => Num.sum(parseWarehouseDateTime(row.timestamp), Math.ceil(row.durationMs))),
		(ms) => !Number.isNaN(ms),
	)
	return {
		startTime: formatWarehouseDateTime(
			Num.min(parseWarehouseDateTime(window.startTime), Num.ReducerMin.combineAll(starts)),
		),
		endTime: formatWarehouseDateTime(
			Num.max(parseWarehouseDateTime(window.endTime), Num.ReducerMax.combineAll(ends)),
		),
	}
}

/** The row with `genAi` when the trace holds a GenAI span; as it was when it holds none. */
export const withTraceGenAi = <Row extends { readonly traceId: string }>(row: Row, measures: Measures) =>
	Option.match(Option.fromUndefinedOr(measures[row.traceId]), {
		onNone: () => row,
		onSome: (genAi) => ({ ...row, genAi }),
	})

/** `$0.0412`, or `<$0.0001` for a cost that rounds to nothing: a small cost is not a free call. */
const costText = (usd: number): string => (usd < 0.0001 ? "<$0.0001" : `$${usd.toFixed(4)}`)

/** One table cell for a trace's GenAI figures: `gpt-4.1-mini, 12.4K in / 1.2K out tok, $0.0412`. */
export const genAiCell = (genAi: TraceGenAiMeasure | undefined): string =>
	Option.match(Option.fromUndefinedOr(genAi), {
		onNone: () => "",
		onSome: (measure) =>
			Arr.join(
				[
					...(measure.models.length === 0 ? [] : [genAiModelLabel(measure.models)]),
					...(measure.totalTokens > 0
						? [
								`${formatNumber(measure.inputTokens)} in / ${formatNumber(measure.outputTokens)} out tok`,
							]
						: []),
					...(Num.isGreaterThan(measure.cost, 0) ? [costText(measure.cost)] : []),
				],
				", ",
			),
	})
