export const cardStyles =
	"relative flex min-w-0 flex-col rounded-md border bg-card not-dark:bg-clip-padding text-card-foreground shadow-raised before:pointer-events-none before:absolute before:inset-0 before:rounded-md-inset before:shadow-control"

export const cardHeaderStyles =
	"grid auto-rows-min grid-rows-[auto_auto] items-start gap-1.5 p-4 in-[[data-slot=card]:has(>[data-slot=card-panel])]:pb-3 has-data-[slot=card-action]:grid-cols-[minmax(0,1fr)_auto]"

export const cardTitleStyles = "font-semibold text-title leading-tight text-balance"

export const cardDescriptionStyles = "text-pretty text-muted-foreground text-sm"

export const cardActionStyles = "col-start-2 row-span-2 row-start-1 inline-flex self-start justify-self-end"

export const cardPanelStyles =
	"flex-1 p-4 in-[[data-slot=card]:has(>[data-slot=card-header]:not(.border-b))]:pt-0 in-[[data-slot=card]:has(>[data-slot=card-footer]:not(.border-t))]:pb-0"

export const cardFooterStyles =
	"flex items-center p-4 in-[[data-slot=card]:has(>[data-slot=card-panel])]:pt-3"
