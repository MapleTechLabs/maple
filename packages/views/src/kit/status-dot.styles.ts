import { variants } from "@maple/ui/lib/variants"
import { TONE_FILL } from "@maple/ui/lib/tone"

// A rounded square, the radius service and severity dots share (design-rules: `rounded-dot`).
export const statusDotVariants = variants(
	"relative inline-flex shrink-0 rounded-dot [corner-shape:squircle]",
	{
		defaultVariants: { tone: "neutral", size: "default" },
		variants: {
			tone: {
				// The shared status vocabulary (lib/tone), on the same severity tokens the logs page uses.
				crit: TONE_FILL.crit,
				warn: TONE_FILL.warn,
				ok: TONE_FILL.ok,
				info: TONE_FILL.info,
				done: TONE_FILL.done,
				// In-flight work (running investigations, live streams).
				live: TONE_FILL.live,
				neutral: TONE_FILL.neutral,
				// Colour comes from the caller's className (service colours, severity maps).
				custom: "",
			},
			size: {
				sm: "size-1",
				default: "size-1.5",
				lg: "size-2",
				xl: "size-2.5",
			},
		},
	},
)
