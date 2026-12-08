// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The log queries on fixture data, for parity tests, scene tests and lab entries in both apps.
 * Each read answers with what `answers` gives it, `"never"` (still loading) or `"fail"`.
 */
import { Effect, Layer } from "effect"
import { type LoadFailure, toLoadFailure } from "../data/load-failure"
import type { LogRecord } from "../kit/logs/log-row-view"
import {
	FIXTURE_ATTRIBUTE_KEYS,
	FIXTURE_FACETS,
	FIXTURE_PATTERNS,
	FIXTURE_TRACE_LOGS,
	FIXTURE_TRACE_SPANS,
	FIXTURE_VOLUME,
	fixtureLogs,
} from "./fixtures"
import type { LogFacets, LogPatterns, LogsSearchPage, LogVolumeBucket } from "./log-source"
import {
	ListLogs,
	ReadLogAttributeKeys,
	ReadLogFacets,
	ReadLogPatterns,
	ReadLogSourceFeatures,
	ReadLogVolume,
	ReadTraceSpans,
	RefreshLogs,
	SearchLogs,
} from "./queries"
import { RetryLogFacets } from "./explorer/LogsRail"
import { RetryLogPatterns } from "./explorer/LogsStreamArea"

/** One read's fixture: a value, still loading, or a failure. */
export type FixtureAnswer<A> = A | "never" | Readonly<{ fail: LoadFailure }>

export const FIXTURE_FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

const answer = <A>(value: FixtureAnswer<A>): Effect.Effect<A, LoadFailure> =>
	value === "never"
		? Effect.never
		: typeof value === "object" && value !== null && "fail" in value
			? Effect.fail(value.fail)
			: Effect.succeed(value)

export type LogFixtureAnswers = Readonly<{
	list?: FixtureAnswer<LogsSearchPage> | undefined
	facets?: FixtureAnswer<LogFacets> | undefined
	volume?: FixtureAnswer<ReadonlyArray<LogVolumeBucket>> | undefined
	patterns?: FixtureAnswer<LogPatterns> | undefined
	hasPatterns?: boolean | undefined
	/** The sheet's panels: the trace's logs and spans, and the context around a log. */
	panels?: "answered" | "never" | undefined
}>

/** Eight rows, the error log among them, with more pages to come. */
export const LOADED_PAGE: LogsSearchPage = { logs: fixtureLogs(8), cursor: "cursor-1" }

const panelLogs = (traceId: unknown, order: unknown): ReadonlyArray<LogRecord> =>
	traceId !== undefined ? FIXTURE_TRACE_LOGS : order === "asc" ? [] : fixtureLogs(3, false)

/** Every log read answered from the fixtures (loaded by default). */
export const logFixtureLayer = (answers: LogFixtureAnswers = {}) =>
	Layer.mergeAll(
		SearchLogs.toLayer(() => answer(answers.list ?? LOADED_PAGE)),
		ReadLogFacets.toLayer(() => answer(answers.facets ?? FIXTURE_FACETS)),
		ReadLogVolume.toLayer(() => answer(answers.volume ?? FIXTURE_VOLUME)),
		ReadLogAttributeKeys.toLayer(() => Effect.succeed(FIXTURE_ATTRIBUTE_KEYS)),
		ReadLogPatterns.toLayer(() => answer(answers.patterns ?? FIXTURE_PATTERNS)),
		ReadLogSourceFeatures.toLayer(() => Effect.succeed({ hasPatterns: answers.hasPatterns ?? false })),
		ListLogs.toLayer(({ request }) =>
			answers.panels === "never"
				? Effect.never
				: Effect.succeed(panelLogs(request.traceId, request.order)),
		),
		ReadTraceSpans.toLayer(() =>
			answers.panels === "never" ? Effect.never : Effect.succeed(FIXTURE_TRACE_SPANS),
		),
		RefreshLogs.toLayer(() => Effect.void),
		RetryLogFacets.toLayer(() => Effect.void),
		RetryLogPatterns.toLayer(() => Effect.void),
	)
