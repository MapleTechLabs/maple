// The framework-free part of `./segmented-select`: what Effect UI code takes from it.

export const MULTI_SELECTED_ITEM =
	"border-primary-a4 data-pressed:border-primary-a4 data-pressed:bg-primary-a2 data-pressed:text-foreground hover:bg-primary-a2 active:bg-primary-a2 dark:hover:bg-primary-a2 dark:active:bg-primary-a2"

export const MULTI_ICON_SLOT = "flex size-3.5 shrink-0 items-center justify-center"

export const SEGMENT_LABEL =
	"inline-flex flex-col after:invisible after:h-0 after:overflow-hidden after:font-medium after:content-[attr(data-label)]"

export const SEGMENT_ITEM =
	"data-pressed:border-transparent data-pressed:bg-transparent data-pressed:shadow-none dark:data-pressed:bg-transparent"

export const SEGMENT_PILL =
	"-z-10 absolute inset-0 rounded-md border border-border-raised bg-background shadow-raised dark:bg-input"

export const XS_ITEM = "text-2xs sm:text-2xs"
