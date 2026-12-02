// The framework-free part of `./locked-control`: what Effect UI code takes from it.

/** The wrapper's classes: greyed, no pointer on the control, a focus ring on the wrapper. */
export const lockedControlClass = (className?: string): string =>
	`inline-flex max-w-full cursor-not-allowed rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background *:pointer-events-none *:grayscale ${className ?? ""}`
