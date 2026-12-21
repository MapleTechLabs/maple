import { dialogPopupMotion, scrimMotion } from "./overlay/motion"

export const dialogBackdropStyles = `fixed inset-0 z-50 bg-scrim backdrop-blur-sm ${scrimMotion}`

export const dialogViewportStyles =
	"fixed inset-0 z-50 grid grid-rows-[1fr_auto_3fr] justify-items-center p-4"

export const dialogViewportBottomStickStyles = "max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-12"

export const dialogPopupStyles = `${dialogPopupMotion} relative row-start-2 flex max-h-full min-h-0 w-full min-w-0 max-w-lg origin-center flex-col rounded-2xl border bg-popover not-dark:bg-clip-padding text-popover-foreground opacity-[calc(1-0.1*var(--nested-dialogs))] shadow-popup outline-none -translate-y-[calc(1.25rem*var(--nested-dialogs))] before:pointer-events-none before:absolute before:inset-0 before:rounded-2xl-inset before:shadow-control sm:scale-[calc(1-0.1*var(--nested-dialogs))]`

export const dialogPopupBottomStickStyles =
	"max-sm:max-w-none max-sm:origin-bottom max-sm:rounded-none max-sm:border-x-0 max-sm:border-t max-sm:border-b-0 max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4 max-sm:before:hidden max-sm:before:rounded-none"

export const dialogCloseStyles = "absolute end-2 top-2"

export const dialogHeaderStyles =
	"flex flex-col gap-2 p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pb-3 max-sm:pb-4"

export const dialogFooterStyles =
	"flex flex-col-reverse gap-2 px-6 sm:flex-row sm:justify-end sm:rounded-b-2xl-inset"

export const dialogFooterDefaultStyles =
	"border-t bg-surface-strong pt-4 pb-[max(--spacing(4),env(safe-area-inset-bottom))]"

export const dialogTitleStyles = "font-semibold text-xl leading-tight text-balance"

export const dialogDescriptionStyles = "text-muted-foreground text-sm wrap-break-word"

export const dialogPanelStyles =
	"p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-header])]:pt-1 in-[[data-slot=dialog-popup]:has([data-slot=dialog-footer]:not(.border-t))]:pb-1"
