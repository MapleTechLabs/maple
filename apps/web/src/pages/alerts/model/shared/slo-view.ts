import type { Tone } from "@maple/ui/lib/tone"
import { type TypographyTone } from "@maple/views/kit/typography.helpers"

/** The typography tone of a severity tone: red and amber, anything else the default ink. */
export const toneText = (tone: Tone): TypographyTone | undefined =>
	tone === "crit" ? "error" : tone === "warn" ? "warning" : undefined
