import { Effect, Layer } from "effect"
import { effectSpan } from "./effect-hook.ts"
import { createProbes, type ProbesOptions } from "./probe.ts"

export { probe, type ProbeValues } from "./probe.ts"

/** Connects `probe` calls to Maple for as long as the layer's scope is open, on Effect's own spans. */
export const probesLayer = (options: Omit<ProbesOptions, "activeSpan" | "onProblem">) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const context = yield* Effect.context()
			const run = Effect.runForkWith(context)
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const probes = createProbes({
						...options,
						activeSpan: effectSpan,
						onProblem: (problem) => run(Effect.logWarning("Maple probes", problem)),
					})
					probes.start()
					return probes
				}),
				(probes) => Effect.sync(probes.close),
			)
		}),
	)
