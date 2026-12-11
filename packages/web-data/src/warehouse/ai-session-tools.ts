// The warehouse reads behind `/agent-sessions/tools` and its detail page, and
// the only place in the web app that sees their wire shape.
//
// One `map*` function per endpoint, deliberately: everything downstream speaks
// the view model in `lib/tool-analytics.ts` (epoch-ms buckets,
// `ToolMeasures`), so a contract change lands in one function rather than in
// every table that reads a column.
//
// Two conversions happen here and nowhere else. Buckets arrive as ISO-8601 with
// a literal `Z` and `lastSeen` / `startedAt` as bare warehouse datetimes;
// `toEpochMs` reads both as UTC, where `new Date(value)` would read the bare
// form as local time. Durations stay in nanoseconds all the way to the
// formatters.

import { Effect, Schema, Array as Arr, Option } from "effect"
import {
	AI_TOOLS_OTHER_SERIES_KEY,
	AiToolErrorDetailRequest,
	AiToolErrorFingerprint,
	AiToolErrorSampleCursor,
	AiToolErrorSamplesRequest,
	AiToolErrorsRequest,
	AiToolsBreakdownsRequest,
	AiToolsPeriod,
	AiToolsSeriesRequest,
	AiToolsTotalsRequest,
	AI_TOOL_ERRORS_MAX,
	type AiToolsAggregate,
	type AiToolsBreakdownItem,
	type AiToolErrorItem,
	type AiToolErrorOccurrence,
	type AiToolErrorSessionItem,
	type AiToolErrorVariantItem,
	type AiToolsSeriesResponse,
} from "@maple/domain/http"
import { toEpochMs } from "@maple/ui/lib/time-format"

import {
	OTHER_SERIES_KEY,
	breakdownKeyLabel,
	type ToolBreakdownRow,
	type ToolErrorBreakdownRow,
	type ToolErrorOccurrenceRow,
	type ToolErrorRow,
	type ToolErrorSessionRow,
	type ToolErrorVariantRow,
	type ToolSeriesPoint,
	type ToolTotals,
} from "../lib/tool-analytics"
import { MapleInternalHttp } from "./warehouse-services"

import { WarehouseDateTimeString, decodeInput, runWarehouseQuery } from "./effect-utils"

/**
 * The page's selection, as every endpoint takes it.
 *
 * `tool`, `model`, `service` and `env` are exact matches on facet values;
 * `search` is a tool-name substring and `failingOnly` keeps failed calls alone.
 *
 * Sent identically to all of them so the numbers can never disagree about what
 * they are counting: a totals read narrower than the series read would make the
 * tile and the chart tell different stories about one window.
 */
const AiToolsSelection = Schema.Struct({
	startTime: WarehouseDateTimeString,
	endTime: WarehouseDateTimeString,
	tool: Schema.optional(Schema.String),
	model: Schema.optional(Schema.String),
	service: Schema.optional(Schema.String),
	env: Schema.optional(Schema.String),
	/** Tool-name substring. Non-empty — the caller drops a blank box rather than
	 *  sending one, which the contract refuses. */
	search: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
	failingOnly: Schema.optional(Schema.Boolean),
})
export type AiToolsSelection = typeof AiToolsSelection.Type

const AiToolSeriesInput = Schema.Struct({
	...AiToolsSelection.fields,
	bucketSeconds: Schema.Number,
	/** Absent lets the server derive the split from the selection. The detail
	 *  page sends `none` — see the domain request. */
	split: Schema.optional(Schema.Literals(["tool", "model", "none"])),
})
export type AiToolSeriesInput = typeof AiToolSeriesInput.Type

/** The selection minus the window, spread into a request payload. */
const selectionFields = (input: AiToolsSelection) => ({
	...Option.match(Option.fromUndefinedOr(input.tool), {
		onNone: () => undefined,
		onSome: (tool) => ({ tool }),
	}),
	...Option.match(Option.fromUndefinedOr(input.model), {
		onNone: () => undefined,
		onSome: (model) => ({ model }),
	}),
	...Option.match(Option.fromUndefinedOr(input.service), {
		onNone: () => undefined,
		onSome: (service) => ({ service }),
	}),
	...Option.match(Option.fromUndefinedOr(input.env), {
		onNone: () => undefined,
		onSome: (env) => ({ env }),
	}),
	...Option.match(Option.fromUndefinedOr(input.search), {
		onNone: () => undefined,
		onSome: (search) => ({ search }),
	}),
	...Option.match(Option.fromUndefinedOr(input.failingOnly), {
		onNone: () => undefined,
		onSome: (failingOnly) => ({ failingOnly }),
	}),
})

const measuresOf = (row: AiToolsAggregate): ToolTotals => ({
	calls: row.calls,
	sessions: row.sessions,
	errors: row.errors,
	p50: row.p50,
	p90: row.p90,
	p95: row.p95,
})

/**
 * The API's two synthetic keys, in the words the page uses for them.
 *
 * `''` is a real key: a tool call whose model resolved to neither its parent
 * call's nor its trace's. `other` is the API's own folded tail, which becomes
 * the page's tail so the chart's second fold merges into it rather than
 * ranking it as a series of its own.
 */
const seriesKeyOf = (key: string): string => {
	return key === AI_TOOLS_OTHER_SERIES_KEY ? OTHER_SERIES_KEY : breakdownKeyLabel(key)
}

export function mapToolSeries(response: AiToolsSeriesResponse): ReadonlyArray<ToolSeriesPoint> {
	return Arr.map(response.data, (row) => ({
		bucket: toEpochMs(row.bucket),
		seriesKey: seriesKeyOf(row.seriesKey),
		...measuresOf(row),
	}))
}

export function mapToolBreakdown(rows: ReadonlyArray<AiToolsBreakdownItem>): ReadonlyArray<ToolBreakdownRow> {
	return Arr.map(rows, (row) => ({
		key: row.key,
		...measuresOf(row),
		lastSeen: toEpochMs(row.lastSeen),
		firstSeen: toEpochMs(row.firstSeen),
	}))
}

/**
 * The chart's series. What they are keyed by is the server's decision, derived
 * from the selection — the response says which in `seriesKind`, and the client
 * carries that through rather than re-deriving it.
 */
export const getAiToolSeries = Effect.fn("AiSessionTools.series")(function* ({
	data,
}: {
	data: AiToolSeriesInput
}) {
	const input = yield* decodeInput(AiToolSeriesInput, data, "aiToolSeries")
	const result = yield* runWarehouseQuery("aiToolSeries", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.toolsSeries({
				payload: new AiToolsSeriesRequest({
					startTime: input.startTime,
					endTime: input.endTime,
					bucketSeconds: input.bucketSeconds,
					...Option.match(Option.fromUndefinedOr(input.split), {
						onNone: () => undefined,
						onSome: (split) => ({ split }),
					}),
					...selectionFields(input),
				}),
			})
		}),
	)
	return { data: mapToolSeries(result), seriesKind: result.seriesKind }
})

/**
 * The window's totals, and by default the two the overview compares them
 * against: the equal-length window before it, and every session in it.
 *
 * `periods` is which of the three to measure — each is its own scan, so a page
 * that draws no deltas asks for `current` alone.
 */
const AiToolTotalsInput = Schema.Struct({
	...AiToolsSelection.fields,
	periods: Schema.optional(Schema.Array(AiToolsPeriod)),
})
export type AiToolTotalsInput = typeof AiToolTotalsInput.Type

export const getAiToolTotals = Effect.fn("AiSessionTools.totals")(function* ({
	data,
}: {
	data: AiToolTotalsInput
}) {
	const input = yield* decodeInput(AiToolTotalsInput, data, "aiToolTotals")
	const result = yield* runWarehouseQuery("aiToolTotals", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.toolsTotals({
				payload: new AiToolsTotalsRequest({
					startTime: input.startTime,
					endTime: input.endTime,
					...Option.match(Option.fromUndefinedOr(input.periods), {
						onNone: () => undefined,
						onSome: (periods) => ({ periods }),
					}),
					...selectionFields(input),
				}),
			})
		}),
	)
	return {
		current: measuresOf(result.current),
		// Nothing ran in the comparison window reads as "no comparison", not as
		// -100%: `toolDelta` refuses to divide by a previous window of zero. A
		// caller that did not ask for the window reads the same way.
		previous: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(result.previous), measuresOf)),
		// Zero rather than absent: the tile that states a share against it is the
		// overview's, and the overview always asks for the period.
		allSessions: result.allSessions ?? 0,
		// `''` where nothing matched, which `toEpochMs` reads as NaN — the header
		// drops the clause rather than printing an Invalid Date.
		firstSeen: toEpochMs(result.firstSeen),
		lastSeen: toEpochMs(result.lastSeen),
		description: result.description,
	}
})

/**
 * The Tools table's rows.
 *
 * Scoped to the rest of the selection but not to the selected tool — the table
 * is how a reader picks a different one, so filtering by the current one would
 * strand them on the single row they already clicked.
 */
export const getAiToolBreakdowns = Effect.fn("AiSessionTools.breakdowns")(function* ({
	data,
}: {
	data: AiToolsSelection
}) {
	const input = yield* decodeInput(AiToolsSelection, data, "aiToolBreakdowns")
	const result = yield* runWarehouseQuery("aiToolBreakdowns", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.toolsBreakdowns({
				payload: new AiToolsBreakdownsRequest({
					startTime: input.startTime,
					endTime: input.endTime,
					...selectionFields(input),
				}),
			})
		}),
	)
	return { tools: mapToolBreakdown(result.tools) }
})

/**
 * The bounds here MIRROR the domain request's, deliberately.
 *
 * `decodeInput` turns a violation into a `WarehouseDecodeError` the page can
 * render; the domain constructor below throws, which is a defect. A value that
 * only the constructor refuses would therefore crash the page rather than fail
 * the read.
 */
const AiToolErrorsSelection = Schema.Struct({
	...AiToolsSelection.fields,
	/** Required here: these reads are one tool's. */
	tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
})

const AiToolErrorsInput = Schema.Struct({
	...AiToolErrorsSelection.fields,
	/** The trend's bucket, in whole seconds. */
	bucketSeconds: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: AI_TOOL_ERRORS_MAX })),
	),
})
export type AiToolErrorsInput = typeof AiToolErrorsInput.Type

const AiToolErrorDetailInput = Schema.Struct({
	...AiToolErrorsSelection.fields,
	fingerprint: AiToolErrorFingerprint,
})
export type AiToolErrorDetailInput = typeof AiToolErrorDetailInput.Type

const AiToolErrorSamplesInput = Schema.Struct({
	...AiToolErrorDetailInput.fields,
	session: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400))),
	variant: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
	/** The previous page's cursor, exactly as the read handed it back. */
	before: Schema.optional(AiToolErrorSampleCursor),
})
export type AiToolErrorSamplesInput = typeof AiToolErrorSamplesInput.Type

export function mapToolErrors(rows: ReadonlyArray<AiToolErrorItem>): ReadonlyArray<ToolErrorRow> {
	return Arr.map(rows, (row) => ({
		fingerprint: row.fingerprint,
		errorType: row.errorType,
		message: row.message,
		calls: row.calls,
		sessions: row.sessions,
		variants: row.variants,
		firstSeen: toEpochMs(row.firstSeen),
		lastSeen: toEpochMs(row.lastSeen),
		callsSince: row.callsSince,
		trend: Arr.map(row.trend, (point) => ({ bucket: toEpochMs(point.bucket), calls: point.calls })),
	}))
}

const mapErrorSessions = (rows: ReadonlyArray<AiToolErrorSessionItem>): ReadonlyArray<ToolErrorSessionRow> =>
	Arr.map(rows, (row) => ({
		sessionId: row.sessionId,
		vendorId: row.vendorId,
		agentName: row.agentName,
		service: row.service,
		hits: row.hits,
		lastSeen: toEpochMs(row.lastSeen),
	}))

const mapVariants = (rows: ReadonlyArray<AiToolErrorVariantItem>): ReadonlyArray<ToolErrorVariantRow> =>
	Arr.map(rows, (row) => ({ message: row.message, calls: row.calls, lastSeen: toEpochMs(row.lastSeen) }))

const mapOccurrences = (rows: ReadonlyArray<AiToolErrorOccurrence>): ReadonlyArray<ToolErrorOccurrenceRow> =>
	Arr.map(rows, (row) => ({
		timestamp: toEpochMs(row.timestamp),
		traceId: row.traceId,
		spanId: row.spanId,
		sessionId: row.sessionId,
		vendorId: row.vendorId,
		agentName: row.agentName,
		model: row.model,
		service: row.service,
		errorType: row.errorType,
		message: row.message,
		durationNs: row.durationNs,
		statusCode: row.statusCode,
		arguments: row.arguments,
		argumentsBytes: row.argumentsBytes,
		result: row.result,
		resultBytes: row.resultBytes,
	}))

/** Every error group one tool failed with, most failed calls first. */
export const getAiToolErrors = Effect.fn("AiSessionTools.errors")(function* ({
	data,
}: {
	data: AiToolErrorsInput
}) {
	const input = yield* decodeInput(AiToolErrorsInput, data, "aiToolsErrors")
	const result = yield* runWarehouseQuery("aiToolsErrors", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.toolErrors({
				payload: new AiToolErrorsRequest({
					startTime: input.startTime,
					endTime: input.endTime,
					bucketSeconds: input.bucketSeconds,
					...selectionFields(input),
					tool: input.tool,
					...Option.match(Option.fromUndefinedOr(input.limit), {
						onNone: () => undefined,
						onSome: (limit) => ({ limit }),
					}),
				}),
			})
		}),
	)
	return { data: mapToolErrors(result.data) }
})

/** One error group's facts: the sessions it hit, the raw texts it folded, and
 *  where it happens. */
export const getAiToolErrorDetail = Effect.fn("AiSessionTools.errorDetail")(function* ({
	data,
}: {
	data: AiToolErrorDetailInput
}) {
	const input = yield* decodeInput(AiToolErrorDetailInput, data, "aiToolsErrorDetail")
	const result = yield* runWarehouseQuery("aiToolsErrorDetail", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.toolErrorDetail({
				payload: new AiToolErrorDetailRequest({
					startTime: input.startTime,
					endTime: input.endTime,
					...selectionFields(input),
					tool: input.tool,
					fingerprint: input.fingerprint,
				}),
			})
		}),
	)
	return {
		sessions: mapErrorSessions(result.sessions),
		variants: mapVariants(result.variants),
		breakdown: result.breakdown satisfies ReadonlyArray<ToolErrorBreakdownRow>,
	}
})

/** One page of an error group's failed calls, newest first, with their payloads. */
export const getAiToolErrorSamples = Effect.fn("AiSessionTools.errorSamples")(function* ({
	data,
}: {
	data: AiToolErrorSamplesInput
}) {
	const input = yield* decodeInput(AiToolErrorSamplesInput, data, "aiToolsErrorSamples")
	const result = yield* runWarehouseQuery("aiToolsErrorSamples", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.toolErrorSamples({
				payload: new AiToolErrorSamplesRequest({
					startTime: input.startTime,
					endTime: input.endTime,
					...selectionFields(input),
					tool: input.tool,
					fingerprint: input.fingerprint,
					...Option.match(Option.fromUndefinedOr(input.session), {
						onNone: () => undefined,
						onSome: (session) => ({ session }),
					}),
					...Option.match(Option.fromUndefinedOr(input.variant), {
						onNone: () => undefined,
						onSome: (variant) => ({ variant }),
					}),
					...Option.match(Option.fromUndefinedOr(input.before), {
						onNone: () => undefined,
						onSome: (before) => ({ before }),
					}),
				}),
			})
		}),
	)
	return { occurrences: mapOccurrences(result.occurrences), nextCursor: result.nextCursor }
})
