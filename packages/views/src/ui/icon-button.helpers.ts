// The framework-free part of `./icon-button`: what Effect UI code takes from it.

// An icon-only Button that always carries a name and, by default, a tooltip.

export type IconButtonBaseOptions = Readonly<{
	/** Accessible name, also the tooltip text. */
	label: string
	size?: "icon" | "icon-2xs" | "icon-xs" | "icon-sm" | "icon-lg" | "icon-xl"
	variant?:
		| "default"
		| "secondary"
		| "outline"
		| "ghost"
		| "ghost-muted"
		| "destructive"
		| "destructive-outline"
		| "destructive-ghost"
		| "link"
	/** `pill` for a round button floating over media or a canvas. */
	shape?: "default" | "pill"
	isDisabled?: boolean | undefined
	className?: string
	/** Base UI's `useId` on the tooltip trigger (`base-ui-_r_N_`). */
	triggerId?: string
	/** `false` keeps the aria-label but drops the tooltip trigger. */
	hasTooltip?: boolean
}>
