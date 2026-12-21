import { scrimMotion, sheetPopupMotion } from "./overlay/motion"

export const sheetBackdropStyles = `fixed inset-0 z-50 bg-scrim backdrop-blur-sm ${scrimMotion}`

/** Behind a side panel: a lighter dim and no blur, so the page it edits stays readable. */
export const sheetBackdropPanelStyles = `fixed inset-0 z-50 bg-scrim-panel ${scrimMotion}`

export const sheetViewportStyles = "fixed inset-0 z-50 grid"

export const sheetViewportBottomStyles = "grid grid-rows-[1fr_auto] pt-12"

export const sheetViewportTopStyles = "grid grid-rows-[auto_1fr] pb-12"

export const sheetViewportLeftStyles = "flex justify-start"

export const sheetViewportRightStyles = "flex justify-end"

export const sheetPopupStyles = `${sheetPopupMotion} relative flex max-h-full min-h-0 w-full min-w-0 flex-col bg-popover [--action-bar-backdrop:var(--color-popover)] not-dark:bg-clip-padding text-popover-foreground shadow-popup outline-none before:pointer-events-none before:absolute before:inset-0 before:shadow-control max-sm:before:hidden`

export const sheetPopupBottomStyles =
	"row-start-2 border-t data-ending-style:translate-y-8 data-starting-style:translate-y-8"

export const sheetPopupTopStyles =
	"border-b data-ending-style:-translate-y-8 data-starting-style:-translate-y-8"

export const sheetPopupLeftStyles =
	"w-[calc(100%-(--spacing(12)))] max-w-md border-e data-ending-style:-translate-x-8 data-starting-style:-translate-x-8"

export const sheetPopupRightStyles =
	"col-start-2 w-[calc(100%-(--spacing(12)))] max-w-md border-s data-ending-style:translate-x-8 data-starting-style:translate-x-8"

/**
 * A side sheet's width, by what it holds. `default` a filter list, `detail` a peek at one item,
 * `form` a create or edit form, `wide` reading content (a log, a review), `full` a trace waterfall.
 */
export const sheetSizeStyles = {
	default: "sm:max-w-md",
	detail: "sm:max-w-xl",
	form: "sm:max-w-2xl",
	wide: "sm:max-w-3xl",
	full: "sm:max-w-[min(1100px,calc(100%-2rem))]",
} as const
export type SheetSize = keyof typeof sheetSizeStyles

export const sheetCloseStyles = "absolute end-2 top-2"

export const sheetHeaderStyles =
	"flex flex-col gap-2 p-6 in-[[data-slot=sheet-popup]:has([data-slot=sheet-panel])]:pb-3 max-sm:pb-4"

export const sheetFooterStyles = "flex flex-col-reverse gap-2 px-6 sm:flex-row sm:justify-end"

export const sheetFooterDefaultStyles =
	"border-t bg-surface-strong pt-4 pb-[max(--spacing(4),env(safe-area-inset-bottom))]"

export const sheetTitleStyles = "font-semibold text-xl leading-tight text-balance"

export const sheetDescriptionStyles = "text-muted-foreground text-sm wrap-break-word"

export const sheetPanelStyles =
	"p-6 in-[[data-slot=sheet-popup]:has([data-slot=sheet-header])]:pt-1 in-[[data-slot=sheet-popup]:has([data-slot=sheet-footer]:not(.border-t))]:pb-1"
