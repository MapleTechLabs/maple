// Hysteresis tuning for the zero-config anomaly detector.
//
// The mechanic lives in `@maple/alerting-core/hysteresis`. A detector nobody
// opted into needs a re-open cooldown that user rules, whose thresholds a human
// chose, do not.

import * as Num from "effect/Number"
import type { AnomalySignalType } from "@maple/domain/http"

import type { HysteresisConfig } from "@maple/alerting-core/hysteresis"

const DEFAULT_HYSTERESIS_CONFIG: HysteresisConfig = {
	breachesToOpen: 2,
	healthyToResolve: 3,
	// One blip stays in the 60-minute window for an hour; a shorter cooldown reopened a third of incidents.
	cooldownMs: Num.multiply(Num.multiply(Num.multiply(3, 60), 60), 1000),
}

/**
 * Per-signal overrides. Throughput outages need an extra breaching tick (15
 * min sustained), but resolve as soon as traffic returns. The cooldown still
 * prevents an edge-of-threshold series from flapping.
 */
const OVERRIDES: Partial<Record<AnomalySignalType, Partial<HysteresisConfig>>> = {
	throughput: { breachesToOpen: 3, healthyToResolve: 1 },
} satisfies Partial<Record<AnomalySignalType, Partial<HysteresisConfig>>>

/** Each reopen adds a resolve window, up to 3, so a flapping incident holds open; stays under the 1h no-data sweep. */
const MAX_RESOLVE_MULTIPLIER = 3

export const hysteresisConfigFor = (signalType: AnomalySignalType, reopenCount: number): HysteresisConfig => {
	const config = { ...DEFAULT_HYSTERESIS_CONFIG, ...OVERRIDES[signalType] }
	// A recovered outage resolves at once, however often it flapped.
	if (signalType === "throughput") return config
	return {
		...config,
		healthyToResolve: Num.multiply(
			config.healthyToResolve,
			Num.ReducerMin.combine(Num.sum(1, reopenCount), MAX_RESOLVE_MULTIPLIER),
		),
	}
}
