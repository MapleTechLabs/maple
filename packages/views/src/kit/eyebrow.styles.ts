import { TONE_TEXT } from "@maple/ui/lib/tone"
import { variants } from "@maple/ui/lib/variants"

// The small muted label that titles a group of fields, a stat, or a table column, in sentence case.
// `overline` is the canonical section label, `label` the slightly larger stat-tile caption and
// `mono` an uppercase machine tag.
export const eyebrowVariants = variants("font-medium text-muted-foreground", {
	defaultVariants: { variant: "overline" },
	variants: {
		variant: {
			overline: "text-2xs",
			label: "text-xs",
			mono: "font-mono text-3xs uppercase tracking-overline text-foreground-subtle",
		},
	},
})

/** The label's ink when it carries a state: the current step (`primary`), a failure, a warning. */
export const eyebrowToneStyles = {
	...TONE_TEXT,
	"chart-2": "text-chart-2",
	"chart-4": "text-chart-4",
	"chart-5": "text-chart-5",
	foreground: "text-foreground",
	soft: "text-foreground-soft",
	muted: "text-muted-foreground",
	subtle: "text-foreground-subtle",
	interactive: "text-foreground-subtle group-hover:text-foreground-soft",
	primary: "text-primary",
	error: "text-severity-error",
	warning: "text-severity-warn",
} as const

/** `micro` is the 9px label on canvas nodes and minimap ticks. */
export const eyebrowSizeStyles = {
	default: "",
	micro: "text-4xs leading-3",
} as const
