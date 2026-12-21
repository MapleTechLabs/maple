const track =
	"relative inline-flex h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] shrink-0 items-center rounded-full p-px outline-none pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background data-disabled:cursor-not-allowed data-checked:bg-primary data-unchecked:bg-switch-track data-disabled:opacity-64"

// All three tracks derive their width, thumb and travel from a single dimension.
export const switchSizeStyles = {
	sm: `${track} [--thumb-size:--spacing(3.5)]`,
	default: `${track} [--thumb-size:--spacing(5)] sm:[--thumb-size:--spacing(4)]`,
	lg: `${track} [--thumb-size:--spacing(6)] sm:[--thumb-size:--spacing(5)]`,
} as const

export const switchStyles = switchSizeStyles.default

export const switchThumbStyles =
	"pointer-events-none block aspect-square h-full origin-left in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:not-data-disabled:motion-safe:scale-x-110 in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:rounded-thumb-press rounded-(--thumb-size) bg-switch-thumb data-unchecked:bg-switch-thumb-off shadow-thumb [transition:translate_150ms_var(--ease-out),border-radius_150ms_var(--ease-out),scale_100ms_var(--ease-out)] motion-reduce:transition-none data-checked:origin-[var(--thumb-size)_50%] data-checked:translate-x-[calc(var(--thumb-size)-4px)]"
