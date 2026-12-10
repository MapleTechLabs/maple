import { errorRateClass } from "@maple/ui/lib/error-rate"
import { utilizationLevel } from "@maple/ui/lib/utilization"
import { BAR_VALUE_TONE } from "../../../../kit/severity-tokens"
import type { GcpColumn } from "./tabs"

/** A curated column's value colour: an error rate by its rate, a utilization once it runs hot. */
export const valueClass = (spec: GcpColumn, value: number | undefined): string => {
	if (value !== undefined && spec.format === "errorRate") return errorRateClass(value)
	if (value !== undefined && spec.format === "percent" && utilizationLevel(value) !== "ok") {
		return BAR_VALUE_TONE[utilizationLevel(value)]
	}
	return "text-foreground-soft"
}
