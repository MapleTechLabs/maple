import { Effect, Layer } from "effect"
import { bundledTargets } from "./bundle-hook.ts"
import { effectSpan } from "./effect-hook.ts"
import { probeLayer } from "./effect-layer.ts"
import type { ProbeSource } from "./poll.ts"
import { controller, type Binding, type CaptureOptions } from "./runtime.ts"

export type { ProbeSource } from "./poll.ts"

/** Runs the probes a build plugin compiled in. Create one per process. */
export function bundledEffectProbes(options: CaptureOptions) {
	// As with a preload: without a value policy, advertise nothing.
	const targets = typeof options?.allowValue === "function" ? bundledTargets : new Map<string, Binding>()
	const probes = controller(targets, { has: () => true }, options, effectSpan)
	return {
		...probes,
		/** Provide once at the application root. Closing that scope also disarms in-flight captures. */
		layer: (source: ProbeSource) =>
			Layer.merge(
				probeLayer(probes, source),
				Layer.effectDiscard(
					Effect.suspend(() =>
						targets.size === 0
							? Effect.logWarning("Maple Effect probes: no compiled probe target has loaded")
							: Effect.void,
					),
				),
			),
	}
}
