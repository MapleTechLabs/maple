import { tooltipPopupMotion } from "./overlay/motion"

export const tooltipPositionerStyles =
	"z-55 h-(--positioner-height) w-(--positioner-width) max-w-(--available-width) motion-safe:transition-[top,left,right,bottom,transform] data-instant:transition-none"

export const tooltipPopupStyles = `${tooltipPopupMotion} relative flex h-(--popup-height,auto) w-(--popup-width,auto) text-balance rounded-md border bg-popover not-dark:bg-clip-padding text-popover-foreground text-xs shadow-popup before:pointer-events-none before:absolute before:inset-0 before:rounded-md-inset before:shadow-control`

export const tooltipViewportStyles =
	"relative size-full overflow-clip px-(--viewport-inline-padding) py-1 [--viewport-inline-padding:--spacing(2)] data-instant:transition-none **:data-current:data-ending-style:opacity-0 **:data-current:data-starting-style:opacity-0 **:data-previous:data-ending-style:opacity-0 **:data-previous:data-starting-style:opacity-0 **:data-current:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-previous:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-previous:truncate **:data-current:opacity-100 **:data-previous:opacity-100 **:data-current:transition-opacity **:data-previous:transition-opacity"
