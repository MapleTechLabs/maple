import { Context, Layer, Metric } from "effect"
import { constVoid } from "effect/Function"
import { millisToNanos, nowMillis } from "./time.js"

export interface MetricBuffer {
	readonly layer: Layer.Layer<never>
	/** When the cumulative registry began, as OTLP `startTimeUnixNano`. */
	readonly startTimeUnixNano: string
	readonly drain: () => Array<Metric.Metric.Snapshot>
	/** Always 0: a revoke is terminal, so no purge can precede a restore. */
	readonly epoch: () => number
	readonly restore: (items: ReadonlyArray<Metric.Metric.Snapshot>, drainedAt: number) => void
	readonly setDisabled: (value: boolean) => void
	/** Refuse new samples but keep pending ones for the final drain. */
	readonly seal: () => void
}

/**
 * Consent over the cumulative registry. Revoking after capture is terminal for
 * the page: cumulative state cannot forget prior samples, and clearing the
 * registry breaks cached Metric hooks. A late first grant still works.
 * `Sealed` (final flush) takes no samples, and still drains what is pending.
 */
type MetricsState =
	| { readonly _tag: "Uncaptured"; readonly disabled: boolean }
	| { readonly _tag: "Capturing"; readonly dirty: boolean }
	| { readonly _tag: "Revoked"; readonly disabled: boolean }
	| { readonly _tag: "Sealed"; readonly dirty: boolean }

/**
 * Isolated cumulative registry. Drains only after changes, and `restore`
 * re-marks failed exports as pending. An observable metric (`Metric.registerUnsafe`)
 * reads its value at snapshot time and never updates, so while one is registered
 * every consented drain reads it. It holds no cumulative state, so it never starts
 * `Capturing`: only a real sample does, which keeps a revoke before one non-terminal.
 */
export const makeMetricBuffer = (): MetricBuffer => {
	let state: MetricsState = { _tag: "Uncaptured", disabled: false }
	// Same clock and precision as the export time, so the start never lands after it.
	const startTimeUnixNano = String(millisToNanos(nowMillis()))
	const isDisabled = (): boolean =>
		state._tag === "Sealed" || (state._tag !== "Capturing" && state.disabled)
	const onUpdate = (): void => {
		if (state._tag === "Uncaptured" || state._tag === "Capturing")
			state = { _tag: "Capturing", dirty: true }
	}
	// oxlint-disable-next-line typescript/no-explicit-any -- Effect's metric registry holds every metric type
	const registry = new Map<string, Metric.Metric.Metadata<any, any>>()
	// `registerUnsafe` installs no-op update hooks; that is how an observable is told apart.
	const observables = new Set<string>()
	const deleteKey = registry.delete.bind(registry)
	registry.delete = (key) => {
		observables.delete(key)
		return deleteKey(key)
	}
	// Gate hooks so pre-consent updates never enter cumulative state.
	const set = registry.set.bind(registry)
	registry.set = (key, metadata) => {
		const hooks = metadata.hooks
		if (hooks.update === constVoid && hooks.modify === constVoid) {
			observables.add(key)
		} else observables.delete(key)
		// oxlint-disable-next-line typescript/no-explicit-any -- Effect's metric registry holds every metric type
		;(metadata as { hooks: Metric.Metric.Hooks<any, any> }).hooks = {
			get: hooks.get,
			update: (input, context) => {
				if (isDisabled()) return
				hooks.update(input, context)
				onUpdate()
			},
			modify: (input, context) => {
				if (isDisabled()) return
				hooks.modify(input, context)
				onUpdate()
			},
		}
		return set(key, metadata)
	}
	const snapshotContext = Context.make(Metric.MetricRegistry, registry)
	return {
		layer: Layer.succeed(Metric.MetricRegistry, registry),
		startTimeUnixNano,
		drain: () => {
			// Before any sample the registry holds nothing cumulative, so a consented drain may read observables.
			if (state._tag === "Uncaptured")
				return state.disabled || observables.size === 0
					? []
					: [...Metric.snapshotUnsafe(snapshotContext)]
			if (state._tag === "Revoked") return []
			// Sealed drains once: `seal` marks it dirty when an observable needs a last read.
			if (!state.dirty && (state._tag === "Sealed" || observables.size === 0)) return []
			state = { _tag: state._tag, dirty: false }
			return [...Metric.snapshotUnsafe(snapshotContext)]
		},
		epoch: () => 0,
		restore: (items) => {
			if (items.length > 0 && (state._tag === "Capturing" || state._tag === "Sealed")) {
				state = { _tag: state._tag, dirty: true }
			}
		},
		setDisabled: (value) => {
			if (state._tag === "Capturing" || state._tag === "Sealed") {
				if (value) state = { _tag: "Revoked", disabled: true }
			} else {
				state = { ...state, disabled: value }
			}
		},
		seal: () => {
			if (state._tag === "Capturing")
				state = { _tag: "Sealed", dirty: state.dirty || observables.size > 0 }
			else if (state._tag === "Uncaptured")
				state = { _tag: "Sealed", dirty: !state.disabled && observables.size > 0 }
		},
	}
}
