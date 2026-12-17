import { Number as Num, Clock, Effect, Schema } from "effect"
import {
	AI_SESSION_DETAILS_MAX_SESSIONS,
	AiEvaluationFilter,
	AI_SESSION_SPANS_MAX_TRACE_IDS,
	AiSessionSortDir,
	AiSessionSortKey,
	AiSessionSpanCursor,
	AiSessionSpanScope,
	GetAiSessionSpansRequest,
	GetAiSessionSummaryRequest,
	ListAiSessionDetailsRequest,
	ListAiSessionsDistributionsRequest,
	ListAiSessionsFacetsRequest,
	ListAiSessionsRequest,
} from "@maple/domain/http"
import { MapleInternalHttp } from "./warehouse-services"
import { WarehouseDateTimeString, decodeInput, runWarehouseQuery } from "./effect-utils"

import { formatWarehouseDateTime } from "@maple/query-client"

const ListAiSessionsInput = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	limit: Schema.optional(Schema.Number),
	offset: Schema.optional(Schema.Number),
	vendorIds: Schema.optional(Schema.Array(Schema.String)),
	serviceNames: Schema.optional(Schema.Array(Schema.String)),
	deploymentEnvs: Schema.optional(Schema.Array(Schema.String)),
	models: Schema.optional(Schema.Array(Schema.String)),
	agentNames: Schema.optional(Schema.Array(Schema.String)),
	toolNames: Schema.optional(Schema.Array(Schema.String)),
	providers: Schema.optional(Schema.Array(Schema.String)),
	operations: Schema.optional(Schema.Array(Schema.String)),
	search: Schema.optional(Schema.String),
	hasErrors: Schema.optional(Schema.Boolean),
	excludeTraceSessions: Schema.optional(Schema.Boolean),
	durationMinMs: Schema.optional(Schema.Number),
	durationMaxMs: Schema.optional(Schema.Number),
	costMin: Schema.optional(Schema.Number),
	costMax: Schema.optional(Schema.Number),
	tokensMin: Schema.optional(Schema.Number),
	tokensMax: Schema.optional(Schema.Number),
	llmCallsMin: Schema.optional(Schema.Number),
	llmCallsMax: Schema.optional(Schema.Number),
	toolCallsMin: Schema.optional(Schema.Number),
	toolCallsMax: Schema.optional(Schema.Number),
	evaluation: Schema.optional(AiEvaluationFilter),
	sortBy: Schema.optional(AiSessionSortKey),
	sortDir: Schema.optional(AiSessionSortDir),
})
export type ListAiSessionsInput = typeof ListAiSessionsInput.Type

const defaultTimeRange = (nowMs: number) => {
	return {
		startTime: formatWarehouseDateTime(
			Num.subtract(nowMs, Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)),
		),
		endTime: formatWarehouseDateTime(nowMs),
	}
}

export const listAiSessions = Effect.fn("AiSessions.listAiSessions")(function* ({
	data,
}: {
	data: ListAiSessionsInput
}) {
	const input = yield* decodeInput(ListAiSessionsInput, data, "listAiSessions")
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const result = yield* runWarehouseQuery("listAiSessions", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.list({
				// Everything but the window passes through by name; the request
				// schema is where each field's bounds live.
				payload: new ListAiSessionsRequest({
					...input,
					startTime: input.startTime ?? fallback.startTime,
					endTime: input.endTime ?? fallback.endTime,
				}),
			})
		}),
	)
	return { data: result.data }
})

// List details (the facts of a page's other spans, read after the page renders)

const AiSessionDetailsInput = Schema.Struct({
	startTime: WarehouseDateTimeString,
	endTime: WarehouseDateTimeString,
	sessionIds: Schema.Array(Schema.String).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(AI_SESSION_DETAILS_MAX_SESSIONS),
	),
	vendorIds: Schema.optional(Schema.Array(Schema.String)),
	serviceNames: Schema.optional(Schema.Array(Schema.String)),
	deploymentEnvs: Schema.optional(Schema.Array(Schema.String)),
	models: Schema.optional(Schema.Array(Schema.String)),
	agentNames: Schema.optional(Schema.Array(Schema.String)),
	toolNames: Schema.optional(Schema.Array(Schema.String)),
	providers: Schema.optional(Schema.Array(Schema.String)),
	operations: Schema.optional(Schema.Array(Schema.String)),
	search: Schema.optional(Schema.String),
})
export type AiSessionDetailsInput = typeof AiSessionDetailsInput.Type

/**
 * One page's details — see `ListAiSessionDetailsRequest`. Not an atom: it is
 * fetched once per page the list has already rendered and merged into the
 * rows, so nothing re-renders from a skeleton on its account.
 */
export const getAiSessionDetails = Effect.fn("AiSessions.aiSessionDetails")(function* ({
	data,
}: {
	data: AiSessionDetailsInput
}) {
	const input = yield* decodeInput(AiSessionDetailsInput, data, "aiSessionDetails")
	const result = yield* runWarehouseQuery("aiSessionDetails", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.details({
				payload: new ListAiSessionDetailsRequest(input),
			})
		}),
	)
	return { data: result.data }
})

const AiSessionsFacetsInput = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
})
export type AiSessionsFacetsInput = typeof AiSessionsFacetsInput.Type

export const getAiSessionsFacets = Effect.fn("AiSessions.aiSessionsFacets")(function* ({
	data,
}: {
	data: AiSessionsFacetsInput
}) {
	const input = yield* decodeInput(AiSessionsFacetsInput, data, "aiSessionsFacets")
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const result = yield* runWarehouseQuery("aiSessionsFacets", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.facets({
				payload: new ListAiSessionsFacetsRequest({
					startTime: input.startTime ?? fallback.startTime,
					endTime: input.endTime ?? fallback.endTime,
				}),
			})
		}),
	)
	return {
		vendors: result.vendors,
		services: result.services,
		environments: result.environments,
		models: result.models,
		agents: result.agents,
		tools: result.tools,
		providers: result.providers,
		operations: result.operations,
	}
})

// List distributions (filter sidebar histograms and percentile presets)

/** Same window as the facets, and as unfiltered — see `ListAiSessionsDistributionsRequest`. */
export const getAiSessionsDistributions = Effect.fn("AiSessions.aiSessionsDistributions")(function* ({
	data,
}: {
	data: AiSessionsFacetsInput
}) {
	const input = yield* decodeInput(AiSessionsFacetsInput, data, "aiSessionsDistributions")
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const result = yield* runWarehouseQuery("aiSessionsDistributions", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.distributions({
				payload: new ListAiSessionsDistributionsRequest({
					startTime: input.startTime ?? fallback.startTime,
					endTime: input.endTime ?? fallback.endTime,
				}),
			})
		}),
	)
	return {
		durationMs: result.durationMs,
		cost: result.cost,
		totalTokens: result.totalTokens,
		llmCalls: result.llmCalls,
		toolCalls: result.toolCalls,
	}
})

const AiSessionSpansInput = Schema.Struct({
	sessionId: Schema.String.check(Schema.isMinLength(1)),
	// Optional, and sent as a pair. A caller that knows the session's bounds —
	// anything opened from the list, and any link the detail page has already
	// stamped — gets the partition-pruned read; one that does not lets the
	// warehouse find the session by id across retention.
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	/** `all` when absent — the first page of a session. */
	scope: Schema.optional(AiSessionSpanScope),
	/** The previous page's `nextCursor`. */
	after: Schema.optional(AiSessionSpanCursor),
	/** A turn's traces, for its `app` spans — needs the window. */
	traceIds: Schema.optional(
		Schema.Array(Schema.String).check(Schema.isMaxLength(AI_SESSION_SPANS_MAX_TRACE_IDS)),
	),
	limit: Schema.optional(Schema.Number),
})
export type AiSessionSpansInput = typeof AiSessionSpansInput.Type

export const getAiSessionSpans = Effect.fn("AiSessions.aiSessionSpans")(function* ({
	data,
}: {
	data: AiSessionSpansInput
}) {
	const input = yield* decodeInput(AiSessionSpansInput, data, "aiSessionSpans")
	yield* Effect.annotateCurrentSpan("sessionId", input.sessionId)
	const result = yield* runWarehouseQuery("aiSessionSpans", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.spans({
				payload: new GetAiSessionSpansRequest({
					sessionId: input.sessionId,
					// Spread rather than assigned: the payload keys are `optionalKey`,
					// so an explicit `undefined` is not the same as an absent key.
					...(input.startTime !== undefined && input.endTime !== undefined
						? { startTime: input.startTime, endTime: input.endTime }
						: undefined),
					...(input.scope !== undefined && { scope: input.scope }),
					...(input.after !== undefined && { after: input.after }),
					...(input.traceIds !== undefined && { traceIds: input.traceIds }),
					...(input.limit !== undefined && { limit: input.limit }),
				}),
			})
		}),
	)
	return { data: result.data, nextCursor: result.nextCursor }
})

const AiSessionSummaryInput = Schema.Struct({
	sessionId: Schema.String.check(Schema.isMinLength(1)),
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
})
export type AiSessionSummaryInput = typeof AiSessionSummaryInput.Type

/** The whole session's totals, however many spans it has — see `GetAiSessionSummaryResponse`. */
export const getAiSessionSummary = Effect.fn("AiSessions.aiSessionSummary")(function* ({
	data,
}: {
	data: AiSessionSummaryInput
}) {
	const input = yield* decodeInput(AiSessionSummaryInput, data, "aiSessionSummary")
	yield* Effect.annotateCurrentSpan("sessionId", input.sessionId)
	return yield* runWarehouseQuery("aiSessionSummary", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.aiSessionsInternal.summary({
				payload: new GetAiSessionSummaryRequest({
					sessionId: input.sessionId,
					...(input.startTime !== undefined && input.endTime !== undefined
						? { startTime: input.startTime, endTime: input.endTime }
						: undefined),
				}),
			})
		}),
	)
})
