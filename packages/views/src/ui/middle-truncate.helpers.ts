// Framework-free state, ids and helpers the Effect UI kit reads.

// Keeps the last `tail` characters visible and ellipsizes the middle. Pure CSS; the full
// value is always in `title`.

export interface MiddleTruncateOptions {
	readonly text: string
	readonly tail?: number | undefined
	readonly mono?: boolean | undefined
	readonly className?: string | undefined
}
