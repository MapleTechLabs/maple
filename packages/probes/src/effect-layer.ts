import { Effect, Layer, Stream } from "effect"
import { newProblems, poll, pollFailureReason, type Pollable, type ProbeSource } from "./poll.ts"

/** Polls for as long as the layer's scope is open, then disarms the probes. */
export const probeLayer = (probes: Pollable & { readonly close: () => void }, source: ProbeSource) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const signal = yield* Effect.abortSignal
			yield* Stream.fromAsyncIterable(poll(probes, source, signal), pollFailureReason).pipe(
				Stream.filter(newProblems()),
				Stream.runForEach((status) => Effect.logWarning("Maple Effect probes", status)),
				Effect.catch((reason) => Effect.logWarning("Maple Effect probe polling stopped", reason)),
				Effect.forkScoped,
			)
			yield* Effect.addFinalizer(() => Effect.sync(() => probes.close()))
		}),
	)
