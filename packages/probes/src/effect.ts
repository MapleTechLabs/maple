import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Effect, Layer, Stream } from "effect"
import { effectSpan } from "./effect-hook.ts"
import { effectFunctions, instrumentEffects } from "./effect-transform.ts"
import { install, type Target } from "./loader.ts"
import { poll, pollFailureReason, type ProbeSource } from "./poll.ts"
import { sensitiveParameter, type CaptureOptions } from "./runtime.ts"

export interface EffectProbePolicy {
	/** Exact local ESM files, registered before their first import. */
	readonly modules: readonly URL[]
	/** Only explicitly approved scalar arguments can appear in discovery or capture. */
	readonly allow: (candidate: { readonly spanName: string; readonly parameter: string }) => boolean
	/** Optional stricter local check on the selected scalar before any budget is spent. */
	readonly allowValue?: CaptureOptions["allowValue"]
}

export function installEffectProbes(policy: EffectProbePolicy) {
	const targets: Target[] = []
	const seen = new Set<string>()
	for (const module of policy.modules) {
		const file = fileURLToPath(module)
		const parsed = effectFunctions(file, readFileSync(file, "utf8"))
		for (const fn of parsed?.functions ?? []) {
			const spanName = fn.name
			if (seen.has(spanName)) throw new Error(`Ambiguous Effect probe span: ${spanName}`)
			seen.add(spanName)
			const parameters = fn.parameters.filter(
				(parameter) =>
					/^[A-Za-z_$][\w$]{0,127}$/.test(parameter) &&
					!sensitiveParameter(parameter) &&
					policy.allow({ spanName, parameter }) === true,
			)
			if (parameters.length > 0)
				targets.push({ module, id: spanName, name: spanName, spanName, parameters })
		}
	}
	const probes = install(targets, instrumentEffects, {
		readSpan: effectSpan,
		allowValue: policy.allowValue,
	})
	return {
		...probes,
		/** Provide once at the application root. Closing that scope also disarms in-flight captures. */
		layer(source: ProbeSource) {
			return Layer.effectDiscard(
				Effect.gen(function* () {
					const signal = yield* Effect.abortSignal
					const statuses = Stream.fromAsyncIterable(poll(probes, source, signal), pollFailureReason)
					yield* statuses.pipe(
						Stream.changes,
						Stream.runForEach((status) =>
							status === "offline" ||
							status === "forbidden" ||
							status === "invalid" ||
							status === "unavailable" ||
							status.startsWith("report-")
								? Effect.logWarning("Maple Effect probes", status)
								: Effect.void,
						),
						Effect.catch((reason) =>
							Effect.logWarning("Maple Effect probe polling stopped", reason),
						),
						Effect.forkScoped,
					)
					yield* Effect.addFinalizer(() => Effect.sync(() => probes.close()))
				}),
			)
		},
	}
}
