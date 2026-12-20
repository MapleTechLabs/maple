import { describe, expect, it } from "vitest"
import { Effect } from "effect"
import { foldObservation, type HysteresisRow } from "@maple/alerting-core/hysteresis"
import { hysteresisConfigFor } from "./hysteresis-config"

const TICK_MS = 5 * 60 * 1000

/** Healthy ticks an open incident needs before it resolves. */
const healthyTicksToResolve = (signal: "latency_p95" | "throughput", reopenCount: number): number => {
	let row: HysteresisRow = {
		consecutiveBreaches: 0,
		consecutiveHealthy: 0,
		incidentOpen: true,
		lastResolvedAtMs: null,
	}
	for (let tick = 1; tick <= 60; tick++) {
		const outcome = Effect.runSync(
			foldObservation(row, "healthy", hysteresisConfigFor(signal, reopenCount), tick * TICK_MS),
		)
		if (outcome.transition === "resolve") return tick
		row = {
			...row,
			consecutiveBreaches: outcome.consecutiveBreaches,
			consecutiveHealthy: outcome.consecutiveHealthy,
		}
	}
	return Number.POSITIVE_INFINITY
}

describe("hysteresisConfigFor", () => {
	it("still resolves a recovered outage on the first healthy tick, even after reopens", () => {
		for (const reopens of [0, 1, 5]) expect(healthyTicksToResolve("throughput", reopens)).toBe(1)
	})
})
