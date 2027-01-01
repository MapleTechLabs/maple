import type { Effect } from "effect"
import { captureEffect } from "./effect-hook.ts"
import { hooks, type Binding } from "./runtime.ts"

/** Every probe target compiled into this bundle, filled in as the instrumented modules load. */
export const bundledTargets = new Map<string, Binding>()

/** The build plugin writes calls to this. A repeated name keeps its first slot. */
export function captureBundledEffect(
	name: string,
	parameters: readonly string[],
	offsets: readonly number[],
) {
	const known = bundledTargets.get(name)
	// Two plugins can pick the same name. Never export one function's argument under the other's label.
	if (known && known.parameters.join() !== parameters.join())
		return <A, E, R>(body: Effect.Effect<A, E, R>) => body
	const slot = known?.slot ?? hooks.length
	if (!known) {
		hooks.push(undefined)
		bundledTargets.set(name, { spanName: name, parameters, slot })
	}
	return captureEffect(slot, offsets)
}
