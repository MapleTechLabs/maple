// The framework-free part of `./truncated-text`: what Effect UI code takes from it.

// One line of text cut with an ellipsis, the full text as its tooltip.

export interface TruncatedTextOptions {
	readonly text: string
	readonly mono?: boolean
	/** `"overflow"`: the full value in a tooltip, only while it is cut off. */
	readonly tooltip?: "title" | "overflow" | "none"
	readonly className?: string
}
