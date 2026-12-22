import { anchoredPopupMotion } from "./overlay/motion"
import { popupSurfaceStyles } from "./popup-surface.styles"

export const popoverPositionerStyles =
	"z-55 h-(--positioner-height) w-(--positioner-width) max-w-(--available-width) transition-transform motion-reduce:transition-none data-instant:transition-none"

export const popoverPopupStyles = `${anchoredPopupMotion} ${popupSurfaceStyles} relative flex h-(--popup-height,auto) w-(--popup-width,auto) min-w-0 max-w-full rounded-lg before:rounded-lg-inset outline-none has-data-[slot=calendar]:rounded-2xl has-data-[slot=calendar]:before:rounded-2xl-inset`

export const popoverViewportStyles =
	"relative size-full max-h-(--available-height) overflow-clip rounded-[inherit] px-(--viewport-inline-padding) has-data-[slot=calendar]:p-2 data-instant:transition-none **:data-current:data-ending-style:opacity-0 **:data-current:data-starting-style:opacity-0 **:data-previous:data-ending-style:opacity-0 **:data-previous:data-starting-style:opacity-0 **:data-current:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-previous:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-current:opacity-100 **:data-previous:opacity-100 **:data-current:transition-opacity **:data-previous:transition-opacity"

/** The content's inset. The variable, not `px-*`: the viewport's width sum reads it. */
export const popoverPaddingStyles = {
	none: "[--viewport-inline-padding:0px] py-0",
	sm: "[--viewport-inline-padding:--spacing(3)] py-3",
	default: "[--viewport-inline-padding:--spacing(4)] py-4",
} as const

export const popoverViewportScrollStyles = "not-data-transitioning:overflow-y-auto overscroll-contain"

export const popoverTitleStyles = "font-semibold text-lg leading-tight"

export const popoverDescriptionStyles = "text-muted-foreground text-sm"
