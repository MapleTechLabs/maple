import { ERROR_RATE_FILL, ERROR_RATE_TEXT, errorRateLevel } from "@maple/ui/lib/error-rate"

/** An error rate's bar fill and text tone, muted while it is neutral. */
export const errorTone = (rate: number): Readonly<{ bar: string; text: string }> => {
	const level = errorRateLevel(rate)
	return {
		bar: ERROR_RATE_FILL[level],
		text: level === "neutral" ? "text-muted-foreground" : ERROR_RATE_TEXT[level],
	}
}
