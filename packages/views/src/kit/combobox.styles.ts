import { anchoredPopupMotion } from "./overlay/motion"

export const comboboxChipsInputStyles =
	"min-w-12 flex-1 text-base outline-none placeholder:text-foreground-subtle sm:text-ui [[data-slot=combobox-chip]+&]:ps-0.5"

export const comboboxChipsInputSmStyles = "ps-1.5"

export const comboboxChipsInputDefaultStyles = "ps-2"

export const comboboxInputGroupStyles =
	"relative not-has-[>*.w-full]:w-fit w-full text-foreground has-disabled:opacity-64"

export const comboboxStartAddonStyles =
	"pointer-events-none absolute inset-y-0 start-px z-10 flex items-center ps-[calc(--spacing(3)-1px)] text-muted-foreground has-[+[data-size=sm]]:ps-[calc(--spacing(2.5)-1px)] [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:-mx-0.5"

export const comboboxInputStartAddonStyles =
	"data-[size=sm]:*:data-[slot=combobox-input]:ps-[calc(--spacing(7.5)-1px)] *:data-[slot=combobox-input]:ps-[calc(--spacing(8.5)-1px)] sm:data-[size=sm]:*:data-[slot=combobox-input]:ps-[calc(--spacing(7)-1px)] sm:*:data-[slot=combobox-input]:ps-[calc(--spacing(8)-1px)]"

export const comboboxInputSmStyles =
	"has-[+[data-slot=combobox-trigger],+[data-slot=combobox-clear]]:*:data-[slot=combobox-input]:pe-6.5"

export const comboboxInputDefaultStyles =
	"has-[+[data-slot=combobox-trigger],+[data-slot=combobox-clear]]:*:data-[slot=combobox-input]:pe-7"

export const comboboxInputControlStyles = "has-disabled:opacity-100"

export const comboboxTriggerStyles =
	"absolute top-1/2 inline-flex size-8 shrink-0 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border border-transparent text-muted-foreground outline-none pointer-coarse:after:absolute pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground active:text-foreground has-[+[data-slot=combobox-clear]]:hidden sm:size-7 [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:pointer-events-none [&_svg]:shrink-0"

export const comboboxTriggerSmStyles = "end-0"

export const comboboxTriggerDefaultStyles = "end-0.5"

export const comboboxPositionerStyles = "z-55 select-none"

export const comboboxPopupFrameStyles = `${anchoredPopupMotion} relative flex max-h-full min-w-(--anchor-width) max-w-(--available-width) rounded-lg border bg-popover not-dark:bg-clip-padding shadow-popup before:pointer-events-none before:absolute before:inset-0 before:rounded-lg-inset before:shadow-control`

export const comboboxPopupStyles =
	"flex max-h-[min(var(--available-height),23rem)] flex-1 flex-col text-foreground"

export const comboboxItemStyles =
	"grid min-h-8 in-data-[side=none]:min-w-[calc(var(--anchor-width)+1.25rem)] cursor-default grid-cols-[1fr_1rem] items-center gap-2 rounded-sm-inset py-1 ps-2 pe-2 text-base outline-none data-disabled:pointer-events-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-ui [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:pointer-events-none [&_svg]:shrink-0"

export const comboboxItemIndicatorStyles = "col-start-2 row-start-1"

export const comboboxItemTextStyles = "col-start-1 row-start-1 min-w-0 truncate"

export const comboboxEmptyStyles = "not-empty:p-2 text-center text-base text-muted-foreground sm:text-ui"

export const comboboxListStyles =
	"not-empty:scroll-py-1 not-empty:px-1 not-empty:py-1 in-data-has-overflow-y:pe-3"

export const comboboxChipsStyles =
	"relative inline-flex min-h-9 w-full flex-wrap gap-1 rounded-lg border border-input bg-background not-dark:bg-clip-padding p-[calc(--spacing(1)-1px)] text-base shadow-raised outline-none ring-ring/24 *:min-h-7 before:pointer-events-none before:absolute before:inset-0 before:rounded-lg-inset not-has-disabled:not-focus-within:not-aria-invalid:before:shadow-control focus-within:border-ring focus-within:ring-[3px] has-disabled:pointer-events-none has-data-[size=lg]:min-h-10 has-data-[size=sm]:min-h-8 has-aria-invalid:border-destructive-a4 has-autofill:bg-foreground/4 has-disabled:opacity-64 has-[:disabled,:focus-within,[aria-invalid]]:shadow-none focus-within:has-aria-invalid:border-destructive/64 focus-within:has-aria-invalid:ring-destructive-a2 has-data-[size=lg]:*:min-h-8 has-data-[size=sm]:*:min-h-6 sm:min-h-8 sm:text-ui sm:has-data-[size=lg]:min-h-9 sm:has-data-[size=sm]:min-h-7 sm:*:min-h-6 sm:has-data-[size=lg]:*:min-h-7 sm:has-data-[size=sm]:*:min-h-5 dark:not-has-disabled:bg-input/32 dark:has-autofill:bg-foreground/8 dark:has-aria-invalid:ring-destructive-a3"

// A translucent foreground tint rather than `bg-accent`: in this theme
// --accent, --muted and --secondary are all the same value as the
// chips field's own surface, so a solid token renders the chip
// invisible. Tinting toward the foreground lifts it in dark mode and
// darkens it in light, so the chip reads as a tag in both.
export const comboboxChipStyles =
	"flex min-w-0 max-w-full items-center gap-1 rounded-md-inset border border-border/80 bg-foreground/8 ps-2 font-medium text-foreground text-sm outline-none dark:bg-foreground/12 sm:text-xs/(--text-xs--line-height) [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5"

export const comboboxChipTextStyles = "min-w-0 truncate"

export const comboboxChipRemoveStyles =
	"h-full shrink-0 cursor-pointer px-1.5 text-muted-foreground hover:text-foreground active:text-foreground [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5"
