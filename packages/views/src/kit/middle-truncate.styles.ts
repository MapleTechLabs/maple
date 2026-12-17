// Inline flex so short heads hug their tail without a forced minimum gap, while long names shrink
// and ellipsize the head and keep the last `tail` characters intact.
export const middleTruncateStyles = "inline-flex max-w-full min-w-0 items-baseline"

export const middleTruncateMonoStyles = "font-mono"

export const middleTruncateHeadStyles = "min-w-0 shrink truncate"

export const middleTruncateTailStyles = "shrink-0 whitespace-pre"
