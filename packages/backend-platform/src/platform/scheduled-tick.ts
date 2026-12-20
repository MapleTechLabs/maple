import { Cause, Effect, Record as Rec } from "effect"
import { summarizeCause } from "./describe-cause"

/** Isolate tick failures while letting worker teardown interrupt the scheduled invocation. */
export const makeScheduledTicks = (options: {
	readonly label: string
	readonly namespace: string
	readonly span: (key: string) => { readonly name: string; readonly attributes?: Record<string, string> }
}) => {
	const tickKey = `${options.namespace}.tick`
	const catchFailure = (key: string) =>
		Effect.catchCause((cause: Cause.Cause<unknown>) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logError(`${options.label} tick failed`).pipe(
						Effect.annotateLogs({ "error.message": summarizeCause(cause), [tickKey]: key }),
					),
		)

	const makeTick = <A, E, R>(
		run: Effect.Effect<A, E, R>,
		key: string,
		annotationsFor: (result: A) => Readonly<Record<string, unknown>> | undefined,
	): Effect.Effect<void, never, R> => {
		const span = options.span(key)
		return run.pipe(
			Effect.flatMap((result) => {
				const annotations = annotationsFor(result)
				if (annotations === undefined) return Effect.void
				return Effect.logInfo(`${options.label} tick completed`).pipe(
					Effect.annotateLogs({
						...Rec.mapKeys(annotations, (name) => `${options.namespace}.${name}`),
						[tickKey]: key,
					}),
				)
			}),
			Effect.withSpan(span.name, { attributes: span.attributes }),
			catchFailure(key),
		)
	}
	return { makeTick, catchFailure }
}
