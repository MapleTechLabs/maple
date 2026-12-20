import { assert, it } from "@effect/vitest"
import { Effect, Tracer, Array as Arr } from "effect"
import { updateCurrentSpanName } from "./span-name"

const makeRecordingTracer = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	return { spans, tracer }
}

it.effect("updateCurrentSpanName", () =>
	Effect.gen(function* () {
		{
			// renames the span the tracer recorded
			const { spans, tracer } = makeRecordingTracer()

			yield* updateCurrentSpanName("SELECT alert_rules").pipe(
				Effect.withSpan("Database.execute"),
				Effect.withTracer(tracer),
			)

			// The tracer holds the same instance we mutated, so the renamed value is
			// what any exporter reads when the span ends. If this ever fails, Effect
			// has started freezing or copying spans — see span-name.ts.
			assert.deepStrictEqual(
				Arr.map(spans, (span) => span.name),
				["SELECT alert_rules"],
			)
		}
		{
			// renames only the innermost span
			const { spans, tracer } = makeRecordingTracer()

			yield* updateCurrentSpanName("SELECT actors").pipe(
				Effect.withSpan("Database.execute"),
				Effect.withSpan("ErrorsService.listIssues"),
				Effect.withTracer(tracer),
			)

			assert.deepStrictEqual(Arr.map(spans, (span) => span.name).sort(), [
				"ErrorsService.listIssues",
				"SELECT actors",
			])
		}
		{
			// no-ops without a current span
			const { spans, tracer } = makeRecordingTracer()
			yield* updateCurrentSpanName("SELECT actors").pipe(Effect.withTracer(tracer))
			assert.deepStrictEqual(spans, [])
		}
	}),
)
