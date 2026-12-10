import { errorRateLevel } from "@maple/ui/lib/error-rate"
import type { Tone } from "@maple/ui/lib/tone"

// The small pieces both detail panels share.

/** A quiet error rate reads as healthy, not unknown. */
export const healthTone = (errorRate: number): Tone => {
	const level = errorRateLevel(errorRate)
	return level === "neutral" ? "ok" : level
}

export type EdgeLike = Readonly<{
	hasSampling: boolean
	callCount: number
	estimatedCallCount: number
	errorRate: number
	samplingWeight: number
}>
