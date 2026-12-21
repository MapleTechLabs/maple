import { anchoredPopupMotion } from "./overlay/motion"

export const autocompleteInputGroupStyles =
	"relative not-has-[>*.w-full]:w-fit w-full text-foreground has-disabled:opacity-64"

export const autocompleteStartAddonStyles =
	"pointer-events-none absolute inset-y-0 start-px z-10 flex items-center ps-[calc(--spacing(3)-1px)] text-muted-foreground has-[+[data-size=sm]]:ps-[calc(--spacing(2.5)-1px)] [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:-mx-0.5"

export const autocompleteInputStartAddonStyles =
	"data-[size=sm]:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(7.5)-1px)] *:data-[slot=autocomplete-input]:ps-[calc(--spacing(8.5)-1px)] sm:data-[size=sm]:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(7)-1px)] sm:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(8)-1px)]"

export const autocompleteInputDefaultStyles =
	"has-[+[data-slot=autocomplete-trigger],+[data-slot=autocomplete-clear]]:*:data-[slot=autocomplete-input]:pe-7"

export const autocompleteInputClearStyles =
	"absolute top-1/2 inline-flex size-8 shrink-0 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border border-transparent text-muted-foreground outline-none pointer-coarse:after:absolute pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground active:text-foreground has-[+[data-slot=autocomplete-clear]]:hidden sm:size-7 [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:pointer-events-none [&_svg]:shrink-0"

export const autocompleteInputClearDefaultStyles = "end-0.5"

export const autocompletePositionerStyles = "z-55 select-none"

export const autocompletePopupSurfaceStyles = `${anchoredPopupMotion} relative flex max-h-full min-w-(--anchor-width) max-w-(--available-width) rounded-lg border bg-popover not-dark:bg-clip-padding shadow-popup before:pointer-events-none before:absolute before:inset-0 before:rounded-lg-inset before:shadow-control`

export const autocompletePopupStyles =
	"flex max-h-[min(var(--available-height),23rem)] flex-1 flex-col text-foreground"

export const autocompleteItemStyles =
	"flex min-h-8 cursor-default select-none items-center rounded-sm-inset px-2 py-1 text-base outline-none data-disabled:pointer-events-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-ui"

export const autocompleteGroupStyles = "[[role=group]+&]:mt-1.5"

export const autocompleteGroupLabelStyles = "px-2 py-1.5 font-medium text-muted-foreground text-xs"

export const autocompleteEmptyStyles = "not-empty:p-2 text-center text-base text-muted-foreground sm:text-ui"

export const autocompleteListStyles = "not-empty:scroll-py-1 not-empty:p-1 in-data-has-overflow-y:pe-3"
