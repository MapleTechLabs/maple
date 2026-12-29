import { Effect, Layer } from "effect"
import { bundledTargets } from "./bundle-hook.ts"
import { effectSpan } from "./effect-hook.ts"
import { probeLayer } from "./effect-layer.ts"
import type { ProbeSource } from "./poll.ts"
import { controller, type CaptureOptions } from "./runtime.ts"

export type { ProbeSource } from "./poll.ts"

/** Runs the probes a build plugin compiled in. Carries no parser and reads no source files. */
export function bundledEffectProbes(options: CaptureOptions) {
	const probes = controller(bundledTargets, { has: () => true }, options, effectSpan)
	return {
		...probes,
		/** Provide once at the application root. Closing that scope also disarms in-flight captures. */
		layer: (source: ProbeSource) =>
			Layer.merge(
				probeLayer(probes, source),
				Layer.effectDiscard(
					Effect.suspend(() =>
						bundledTargets.size === 0
							? Effect.logWarning("Maple Effect probes: this build has no probe targets")
							: Effect.void,
					),
				),
			),
	}
}
