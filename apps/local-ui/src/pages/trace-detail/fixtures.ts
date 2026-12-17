// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local trace detail page on fixture data, for its tests: no server, no root. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { FIXTURE_TRACE_ID } from "@maple/views/fixtures/trace-fixture"
import { logFixtureLayer } from "@maple/views/logs/fixture-layers"
import {
	SpanDetailQuery,
	SpanLinkedFromQuery,
	SpanLogsQuery,
	SpanProfileQuery,
} from "@maple/views/kit/traces/SpanQueries"
import type { TraceData } from "@maple/views/traces/trace-data"
import { Effect, Layer, type Option, Stream } from "effect"
import type { NativeContext, NativePageProps } from "../../context"
import { GoBack, RootRequests, Navigate, RefetchedInPlace } from "../../requests"
import { testContext } from "../../testing/context"
import { ReadLocalTrace, ReadSpanLog, RefreshTraceDetail } from "./def"

export const detailProps = (search = "", overrides: Partial<NativeContext> = {}): NativePageProps => ({
	context: testContext(`/traces/${FIXTURE_TRACE_ID}`, search, overrides),
})

export type TraceAnswer =
	| Readonly<{ value: Option.Option<TraceData> }>
	| Readonly<{ fail: LoadFailure }>
	| "never"

const answer = (given: TraceAnswer): Effect.Effect<Option.Option<TraceData>, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

/** The trace read answered from `trace`; the span panel's reads stay in flight. */
export const localTraceDetailFixtureLayer = (trace: TraceAnswer) =>
	Layer.mergeAll(
		ReadLocalTrace.toLayer(Effect.succeed(() => answer(trace))),
		SpanDetailQuery.toLayer(() => Stream.never),
		SpanLogsQuery.toLayer(() => Stream.never),
		SpanProfileQuery.toLayer(Effect.succeed(() => Effect.never)),
		SpanLinkedFromQuery.toLayer(Effect.succeed(() => Effect.never)),
		RefreshTraceDetail.toLayer(() => Effect.void),
		ReadSpanLog.toLayer(() => Effect.succeed(null)),
		GoBack.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		// The log sheet's own reads.
		logFixtureLayer(),
		RootRequests.silent,
	)
