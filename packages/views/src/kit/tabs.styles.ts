export const tabsStyles = "flex flex-col gap-2 data-[orientation=vertical]:flex-row"

export const tabsListStyles =
	"relative z-0 flex w-fit items-center justify-start gap-x-0.5 text-muted-foreground"

/** A row of tabs wider than its box scrolls inside it. */
export const tabsListHorizontalStyles =
	"max-w-full overflow-x-auto overflow-y-hidden scroll-fade-x [scrollbar-width:none]"

export const tabsListVerticalStyles = "data-[orientation=vertical]:flex-col"

export const tabsListDefaultStyles =
	"rounded-lg border border-input bg-surface-recessed p-0.5 text-foreground-subtle"

/** The row overlaps the rule under it by 1px, so the underline covers the rule without being clipped. */
export const tabsListUnderlineStyles =
	"data-[orientation=vertical]:px-1 data-[orientation=horizontal]:-mb-px data-[orientation=horizontal]:py-1 *:data-[slot=tabs-tab]:hover:bg-accent *:data-[slot=tabs-tab]:active:bg-accent"

export const tabsIndicatorStyles =
	"absolute bottom-0 left-0 h-(--active-tab-height) w-(--active-tab-width) translate-x-(--active-tab-left) -translate-y-(--active-tab-bottom) transition-[width,translate] duration-200 ease-out motion-reduce:transition-none"

export const tabsIndicatorUnderlineStyles =
	"z-10 bg-primary data-[orientation=horizontal]:h-0.5 data-[orientation=vertical]:w-0.5 data-[orientation=vertical]:-translate-x-px data-[orientation=horizontal]:translate-y-0"

export const tabsIndicatorDefaultStyles =
	"-z-1 rounded-md-inset border border-border-raised bg-background shadow-raised dark:bg-input"

export const tabsTabStyles =
	"relative flex h-9 shrink-0 grow cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent px-[calc(--spacing(2.5)-1px)] font-medium text-base tabular-nums outline-none hover:text-foreground active:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-disabled:pointer-events-none aria-disabled:cursor-not-allowed aria-disabled:opacity-64 data-[orientation=vertical]:w-full data-[orientation=vertical]:justify-start data-active:text-foreground data-disabled:opacity-64 sm:h-8 sm:text-ui [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:pointer-events-none [&_svg]:-mx-0.5 [&_svg]:shrink-0"

/** As tall as a `SegmentedSelect`; touch keeps the taller tab, since the scrolling row clips a hit slop. */
export const tabsTabDefaultStyles = "rounded-md-inset px-2 sm:h-5.5 pointer-coarse:h-9"

export const tabsPanelStyles =
	"flex-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
