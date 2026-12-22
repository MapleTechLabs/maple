import { variants } from "@maple/ui/lib/variants"
import { toneBoxClass } from "./tone-box"
import { AGENT_ACCENT, TONE_SOFT, TONE_TEXT } from "@maple/ui/lib/tone"

export const badgeVariants = variants(
	"relative inline-flex max-w-full shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-sm border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 [&_svg:not([class*='size-'])]:size-3.5 sm:[&_svg:not([class*='size-'])]:size-3 [&_svg]:pointer-events-none [&_svg]:shrink-0 [button&,a&]:cursor-pointer [button&,a&]:pointer-coarse:after:absolute [button&,a&]:pointer-coarse:after:size-full [button&,a&]:pointer-coarse:after:min-h-11 [button&,a&]:pointer-coarse:after:min-w-11",
	{
		compoundVariants: [
			{ class: "px-1.5", pill: true, size: "xs" },
			{ class: "px-2", pill: true, size: ["dense", "sm", "default"] },
			{ class: "px-2.5", pill: true, size: "lg" },
		],
		defaultVariants: {
			caps: false,
			pill: false,
			size: "default",
			variant: "default",
			weight: "medium",
		},
		variants: {
			size: {
				default:
					"h-5.5 min-w-5.5 px-[calc(--spacing(1)-1px)] text-sm sm:h-4.5 sm:min-w-4.5 sm:text-xs",
				lg: "h-6.5 min-w-6.5 px-[calc(--spacing(1.5)-1px)] text-base sm:h-5.5 sm:min-w-5.5 sm:text-sm",
				sm: "h-5 min-w-5 rounded-sm px-[calc(--spacing(1)-1px)] text-xs sm:h-4 sm:min-w-4 sm:text-3xs",
				// Dense tables and meta rows: fixed 10px on every breakpoint.
				// Meta rows and inline chips: fixed 11px on every breakpoint.
				dense: "h-4.5 min-w-4.5 px-1 text-2xs sm:h-4.5 sm:min-w-4.5 sm:text-2xs [&_svg:not([class*='size-'])]:size-3 sm:[&_svg:not([class*='size-'])]:size-3",
				xs: "h-4 min-w-4 rounded-sm px-1 text-3xs sm:h-4 sm:min-w-4 sm:text-3xs [&_svg:not([class*='size-'])]:size-2.5 sm:[&_svg:not([class*='size-'])]:size-2.5",
			},
			mono: {
				false: "",
				true: "font-mono",
			},
			weight: {
				normal: "font-normal",
				medium: "font-medium",
				semibold: "font-semibold",
			},
			// A machine tag (plan, method, kind): uppercase on the caption tracking.
			caps: {
				false: "",
				true: "uppercase tracking-caption",
			},
			variant: {
				default:
					"bg-primary text-primary-foreground [button&,a&]:hover:bg-primary/90 [button&,a&]:active:bg-primary/90",
				destructive:
					"bg-destructive-solid text-on-fill [button&,a&]:hover:bg-destructive-solid/90 [button&,a&]:active:bg-destructive-solid/90",
				agent: AGENT_ACCENT.soft,
				trace: "border-border-subtle bg-surface-sunken text-muted-foreground group-hover/occurrence:border-primary-a4 group-hover/occurrence:bg-primary-a2 group-hover/occurrence:text-primary",
				"chart-1": "bg-chart-1/12 text-chart-1",
				"chart-2": "bg-chart-2/12 text-chart-2",
				"chart-3": "bg-chart-3/12 text-chart-3",
				"chart-4": "bg-chart-4/12 text-chart-4",
				"chart-5": "bg-chart-5/12 text-chart-5",
				sunken: "bg-surface-sunken text-muted-foreground",
				"info-outline": toneBoxClass("info"),
				"primary-outline": toneBoxClass("primary"),
				"warn-outline": "border-severity-warn-a4 bg-severity-warn-a2 text-severity-warn",
				crit: TONE_SOFT.crit,
				info: TONE_SOFT.info,
				done: TONE_SOFT.done,
				"chart-p50": "bg-chart-p50/15 text-chart-p50",
				live: TONE_SOFT.live,
				// A selected or linked chip in the primary hue: a faint wash on its -a3 edge.
				"live-outline":
					"border-primary-a3 bg-primary-a1 text-primary [button&,a&]:hover:bg-primary-a2 [button&,a&]:active:bg-primary-a2",
				// A namespace label floating over the service map, in the namespace's hue.
				namespace:
					"rounded-md border-namespace-label-edge bg-namespace-label-fill text-namespace-label uppercase tracking-overline",
				// Neutral tinted chip: counts, kinds, quiet metadata.
				muted: "bg-muted text-muted-foreground [button&,a&]:hover:bg-surface-strong [button&,a&]:active:bg-surface-strong",
				// Bordered meta chip on the page surface: services, environments, reopen markers.
				meta: "border-border-subtle bg-background text-muted-foreground [button&,a&]:hover:bg-surface-sunken [button&,a&]:active:bg-surface-sunken",
				outline:
					"border-input bg-background text-foreground dark:bg-input/32 [button&,a&]:hover:bg-surface-sunken [button&,a&]:active:bg-surface-sunken dark:[button&,a&]:hover:bg-input/48 dark:[button&,a&]:active:bg-input/48",
				secondary:
					"bg-secondary text-secondary-foreground [button&,a&]:hover:bg-secondary-hover [button&,a&]:active:bg-secondary-hover",
				ok: TONE_SOFT.ok,
				warn: TONE_SOFT.warn,
				// Tiny uppercase label chip (System, Current, Pinned). Sizes itself, so it
				// resets the size variant.
				tag: "h-auto min-w-0 rounded-sm bg-muted px-1 py-px text-3xs text-muted-foreground uppercase tracking-caption sm:h-auto sm:min-w-0 sm:text-3xs [button&,a&]:hover:bg-surface-strong [button&,a&]:active:bg-surface-strong [button&,a&]:hover:text-foreground [button&,a&]:active:text-foreground",
			},
			// An explicit pill overrides the default corners of namespace and tag.
			pill: {
				false: "",
				true: "rounded-full",
			},
			// A status label can keep its outline and change only the ink.
			textTone: TONE_TEXT,
			textSize: { xs: "text-xs" },
			/** A tinted tag or outline keeps the variant's shape and edge. */
			softTone: { ...TONE_SOFT, throughput: "bg-chart-throughput/15 text-chart-throughput" },
		},
	},
)
