import { effectSpan } from "./effect-hook.ts"
import { probeLayer } from "./effect-layer.ts"
import { instrumentEffects, selectEffects, type EffectSelection } from "./effect-transform.ts"
import { install } from "./loader.ts"
import type { ProbeSource } from "./poll.ts"
import type { CaptureOptions } from "./runtime.ts"

/** `modules` must be registered before their first import. */
export interface EffectProbePolicy extends CaptureOptions, EffectSelection {}

export function installEffectProbes(policy: EffectProbePolicy) {
	const targets = selectEffects(policy).map((target) => ({
		...target,
		id: target.name,
		spanName: target.name,
	}))
	const probes = install(targets, instrumentEffects, policy, effectSpan)
	return {
		...probes,
		/** Provide once at the application root. Closing that scope also disarms in-flight captures. */
		layer: (source: ProbeSource) => probeLayer(probes, source),
	}
}
